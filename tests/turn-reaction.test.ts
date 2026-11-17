/**
 * The DingTalk turn surface: DingTalk has no "typing" primitive, so a turn is
 * announced by a 🤔 reaction on the user's own message and carried by one
 * streaming AI card.
 *
 * These are the DingTalk equivalents of the deleted iLink typing-indicator
 * tests: the reaction is best-effort, and when the card cannot be created the
 * turn must fall back to plain text instead of losing the answer.
 */

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

const sendTextMessage = vi.fn().mockResolvedValue(undefined);
const sendMediaMessage = vi.fn().mockResolvedValue(undefined);

vi.mock("../src/dingtalk/send.js", () => ({
  sendTextMessage: (...args: unknown[]) => sendTextMessage(...args),
  sendMediaMessage: (...args: unknown[]) => sendMediaMessage(...args),
  splitText: (text: string, maxLen: number) =>
    text.length <= maxLen ? [text] : [text.slice(0, maxLen), text.slice(maxLen)],
}));

// The shared stub records the reaction calls; its createAiCard returns nothing,
// which is exactly the degradation path under test.
vi.mock("../src/dingtalk/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/dingtalk/api.js")>();
  const { fakeDingTalkApi } = await import("./helpers/dingtalk.js");
  return { ...actual, createDingTalkApi: () => fakeDingTalkApi };
});

import { DingTalkDSHBridge } from "../src/bridge/bridge.js";
import { defaultConfig } from "../src/config.js";
import { REACTION_THINKING_NAME } from "../src/dingtalk/types.js";
import { fakeDingTalkApi } from "./helpers/dingtalk.js";

const CREDENTIALS = {
  clientId: "ding-client",
  clientSecret: "ding-secret",
  robotCode: "ding-robot",
  cardTemplateId: "tpl-test",
};

const api = fakeDingTalkApi as unknown as {
  addReaction: ReturnType<typeof vi.fn>;
  recallReaction: ReturnType<typeof vi.fn>;
};

const live: DingTalkDSHBridge[] = [];

function makeBridge(options: { connected?: boolean; cardStreaming?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-dingtalk-surface-"));
  const cfg = defaultConfig();
  cfg.storageDir = dir;
  cfg.cardStreaming = options.cardStreaming ?? false;
  cfg.mergeSilenceMs = 0;
  const bridge = new DingTalkDSHBridge({ get: () => undefined, on: () => () => {} }, cfg);
  const anyBridge = bridge as unknown as {
    credentials: unknown;
    replyTarget: unknown;
    beginTyping(userId: string, sessionId: string): void;
    endTyping(userId: string, reason: string): void;
    handleSessionEvent(sessionId: string, event: unknown): void;
    state: { ensureUser(u: string, c: string): unknown; update(u: string, p: unknown): void };
  };
  if (options.connected !== false) anyBridge.credentials = CREDENTIALS;
  live.push(bridge);
  return { bridge, dir, anyBridge };
}

/** Bind u1 to session s1 and point the reply route at one inbound message. */
function bind(anyBridge: ReturnType<typeof makeBridge>["anyBridge"], messageId?: string): void {
  anyBridge.state.ensureUser("u1", "C:\\work");
  anyBridge.state.update("u1", { sessionId: "s1" });
  anyBridge.replyTarget = {
    conversationType: "single",
    conversationId: "c1",
    ...(messageId === undefined ? {} : { messageId }),
    userId: "u1",
    sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=test",
    sessionWebhookExpiresAt: Date.now() + 3_600_000,
  };
}

const assistantEvent = (text: string) => ({
  type: "assistant/message",
  seq: 1,
  data: { turn: 1, step: 1, message: { content: [{ type: "text", text }] } },
});

const flush = async (times = 3): Promise<void> => {
  for (let i = 0; i < times; i++) await new Promise((r) => setImmediate(r));
};

beforeEach(() => {
  vi.clearAllMocks();
  sendTextMessage.mockResolvedValue(undefined);
  sendMediaMessage.mockResolvedValue(undefined);
});

afterEach(async () => {
  for (const bridge of live.splice(0)) await bridge.stop().catch(() => undefined);
});

describe("turn reaction", () => {
  it("adds the thinking reaction when a turn starts and recalls it at turn end", async () => {
    const { anyBridge } = makeBridge();
    bind(anyBridge, "msg-1");

    anyBridge.beginTyping("u1", "s1");
    await flush();
    expect(api.addReaction).toHaveBeenCalledTimes(1);
    expect(api.addReaction.mock.calls[0]![0]).toMatchObject({
      messageId: "msg-1",
      reactionName: REACTION_THINKING_NAME,
    });

    anyBridge.endTyping("u1", "turn-end");
    await flush();
    expect(api.recallReaction).toHaveBeenCalledTimes(1);
    expect(api.recallReaction.mock.calls[0]![0]).toMatchObject({ messageId: "msg-1" });
  });

  it("does nothing without credentials or without a message to react to", async () => {
    const loggedOut = makeBridge({ connected: false });
    bind(loggedOut.anyBridge, "msg-1");
    loggedOut.anyBridge.beginTyping("u1", "s1");
    await flush();
    expect(api.addReaction).not.toHaveBeenCalled();

    const noMessage = makeBridge();
    bind(noMessage.anyBridge);
    noMessage.anyBridge.beginTyping("u1", "s1");
    await flush();
    expect(api.addReaction).not.toHaveBeenCalled();
  });
});

describe("AI card fallback", () => {
  it("a card that cannot be created still delivers the turn as plain text", async () => {
    const { anyBridge } = makeBridge({ cardStreaming: true });
    bind(anyBridge, "msg-2");

    anyBridge.beginTyping("u1", "s1");
    anyBridge.handleSessionEvent("s1", assistantEvent("卡片不可用时的正文"));
    await flush(6);

    expect(sendTextMessage).toHaveBeenCalled();
    expect(String(sendTextMessage.mock.calls[0]![0])).toContain("卡片不可用时的正文");
  });
});
