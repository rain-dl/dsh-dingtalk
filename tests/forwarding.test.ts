/**
 * End-to-end forwarding chain tests: WeChat message → agent.followup
 * (user message, kind 'user') → assistant/message event → sendTextMessage.
 * Both the agent registry and the WeChat send layer are mocked; this
 * verifies the code path the user reported broken ("no AI messages
 * received") without touching the network.
 */

import { describe, expect, it, vi, beforeEach } from "vitest";
import { inboundText } from "./helpers/dingtalk.js";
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

// The bridge builds its DingTalk API client in the constructor; stubbing the
// factory keeps the turn reaction and the AI card off the network.
vi.mock("../src/dingtalk/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/dingtalk/api.js")>();
  const { fakeDingTalkApi } = await import("./helpers/dingtalk.js");
  return { ...actual, createDingTalkApi: () => fakeDingTalkApi };
});

import { DingTalkDSHBridge } from "../src/bridge/bridge.js";
import { defaultConfig } from "../src/config.js";

/** A mock live agent that records followup messages. */
function makeMockAgent(id: string) {
  const received: Array<{ content: unknown; source: unknown }> = [];
  return {
    agent: {
      id,
      status: "idle",
      options: { provider: "deepseek", model: "deepseek-chat" },
      followup: (m: { content: unknown; source: unknown }) => received.push(m),
      steer: () => {},
      cancel: () => {},
      whenIdle: async () => {},
    },
    received,
  };
}

function makeBridge(agent: { agent: unknown; received: unknown[] }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wx-fwd-"));
  const agentsService = {
    create: async () => agent,
    resume: async () => agent,
    get: (id: string) => (id === agent.agent.id ? agent.agent : undefined),
    list: () => [agent.agent],
  };
  const ctx = {
    get: (name: string) => (name === "agents" ? agentsService : undefined),
    on: () => () => {},
  };
const cfg = defaultConfig();
  cfg.cardStreaming = false;
  cfg.storageDir = dir;
  // Merge window off (0ms): this chain must stay observable per message — the
  // merge window has its own suite (tests/merge-window.test.ts).
  cfg.mergeSilenceMs = 0;
  const bridge = new DingTalkDSHBridge(ctx, cfg);
  (bridge as unknown as { credentials: unknown }).credentials = { clientId: "ding-client", clientSecret: "ding-secret", robotCode: "ding-robot", cardTemplateId: "tpl-test" };
  return bridge;
}

function dingtalkTextMessage(text: string) {
  return inboundText(text);
}

describe("WeChat → agent forwarding chain", () => {
  let bridge: DingTalkDSHBridge;
  let mock: ReturnType<typeof makeMockAgent>;

  beforeEach(() => {
    vi.clearAllMocks();
    mock = makeMockAgent("wx-s1");
    bridge = makeBridge(mock);
  });

  it("user message is forwarded as a kind-'user' followup", async () => {
    const anyBridge = bridge as unknown as { handleMessage(m: unknown): Promise<void> };
    await anyBridge.handleMessage(dingtalkTextMessage("帮我看看这个项目"));
    expect(mock.received.length).toBe(1);
    const sent = mock.received[0]!;
    expect(sent.source).toEqual({ kind: "user" });
    expect((sent.content as Array<{ type: string; text?: string }>)[0]!.text).toBe("帮我看看这个项目");
  });

  it("assistant/message event is forwarded to WeChat via sendTextMessage", async () => {
    // Register the user binding the way handleMessage does.
    const anyBridge = bridge as unknown as {
      state: { ensureUser(u: string, c: string): unknown };
      handleSessionEvent(s: string, e: unknown): void;
    };
    anyBridge.state.ensureUser("u1", "C:\\work");
    (anyBridge.state as { update(u: string, p: unknown): void }).update("u1", { sessionId: "wx-s1" });

    // SessionEvent is the wrapped { type, seq, time, data } shape.
    anyBridge.handleSessionEvent("wx-s1", {
      type: "assistant/message",
      seq: 5,
      time: Date.now(),
      data: {
        turn: 1,
        step: 1,
        message: { content: [{ type: "text", text: "你好，这是回复" }] },
      },
    });
    await new Promise((r) => setImmediate(r));

    expect(sendTextMessage).toHaveBeenCalledTimes(1);
    const [text] = sendTextMessage.mock.calls[0]! as [string, unknown];
    expect(text).toContain("你好，这是回复");
  });

  it("assistant/message with only non-text content is skipped silently", () => {
    const anyBridge = bridge as unknown as {
      state: { ensureUser(u: string, c: string): unknown };
      handleSessionEvent(s: string, e: unknown): void;
    };
    anyBridge.state.ensureUser("u1", "C:\\work");
    (anyBridge.state as { update(u: string, p: unknown): void }).update("u1", { sessionId: "wx-s1" });
    anyBridge.handleSessionEvent("wx-s1", {
      type: "assistant/message",
      seq: 6,
      time: Date.now(),
      data: {
        turn: 1,
        step: 2,
        message: { content: [{ type: "tool_use", name: "x" }] },
      },
    });
    expect(sendTextMessage).not.toHaveBeenCalled();
  });

  it("concise mode buffers and flushes only the last text on turn/end", async () => {
    const anyBridge = bridge as unknown as {
      state: { ensureUser(u: string, c: string): unknown };
      handleSessionEvent(s: string, e: unknown): void;
    };
    anyBridge.state.ensureUser("u1", "C:\\work");
    const state = anyBridge.state as { update(u: string, p: unknown): void; getUser(u: string): { silent: boolean } };
    state.update("u1", { sessionId: "wx-s1", silent: true });
    (bridge as unknown as { config: { workSteps: string } }).config.workSteps = "concise";

    anyBridge.handleSessionEvent("wx-s1", {
      type: "assistant/message",
      seq: 7,
      time: Date.now(),
      data: { turn: 1, step: 1, message: { content: [{ type: "text", text: "第一段" }] } },
    });
    anyBridge.handleSessionEvent("wx-s1", {
      type: "assistant/message",
      seq: 8,
      time: Date.now(),
      data: { turn: 1, step: 2, message: { content: [{ type: "text", text: "最终回复" }] } },
    });
    expect(sendTextMessage).not.toHaveBeenCalled();

    anyBridge.handleSessionEvent("wx-s1", { type: "turn/end", seq: 9, time: Date.now(), data: { turn: 1, reason: "success" } });
    await new Promise((r) => setImmediate(r));
    expect(sendTextMessage).toHaveBeenCalledTimes(1);
    const [text] = sendTextMessage.mock.calls[0]! as [string, unknown];
    expect(text).toContain("最终回复");
  });

  it("ignores inbound from a second WeChat user (single-user peer)", async () => {
    const anyBridge = bridge as unknown as { handleMessage(m: unknown): Promise<void> };
    await anyBridge.handleMessage(dingtalkTextMessage("先到先得"));
    expect(mock.received.length).toBe(1);

    await anyBridge.handleMessage(inboundText("第二个人", { senderId: "u2" }));
    expect(mock.received.length).toBe(1);
  });
});
