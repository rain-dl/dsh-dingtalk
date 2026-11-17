/**
 * Cold-start delivery: the three states in which the bridge cannot talk to
 * DingTalk, and what each one does with outbound text.
 *
 *   - no credentials         -> nothing can be sent: DROP (never park forever);
 *   - Stream connection down -> PARK in the one FIFO, flush on recovery;
 *   - credentials rejected   -> DISCARD the queue (retrying cannot help).
 *
 * Cap pressure is covered by pr11-regressions.test.ts; this file keeps the
 * state machine honest.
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

// The bridge builds its DingTalk API client in the constructor; stubbing the
// factory keeps the turn reaction and the AI card off the network.
vi.mock("../src/dingtalk/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/dingtalk/api.js")>();
  const { fakeDingTalkApi } = await import("./helpers/dingtalk.js");
  return { ...actual, createDingTalkApi: () => fakeDingTalkApi };
});

import { DingTalkDSHBridge } from "../src/bridge/bridge.js";
import { defaultConfig } from "../src/config.js";
import { MAX_OUTBOUND_QUEUE, type UserState } from "../src/state.js";

const CREDENTIALS = {
  clientId: "ding-client",
  clientSecret: "ding-secret",
  robotCode: "ding-robot",
  cardTemplateId: "tpl-test",
};

type Live = {
  bridge: DingTalkDSHBridge;
  storageDir: string;
  anyBridge: {
    state: { ensureUser(u: string, c: string): UserState; update(u: string, p: unknown): void };
    handleSessionEvent(sessionId: string, event: unknown): void;
    outboundCache: Array<{ kind: string; text?: string }>;
    streamDown: boolean;
    parkOutbound(userId: string, item: { kind: "text"; text: string }): Promise<void>;
    sendReply(userId: string, text: string): Promise<void>;
    markStreamUp(): void;
    markCredentialsRejected(reason: string): void;
    logout(): Promise<{ ok: boolean; message: string }>;
  };
};

const live: Live[] = [];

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

function makeBridge(agent: { agent: unknown; received: unknown[] }, connected: boolean): Live {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-dingtalk-cold-"));
  const agentsService = {
    create: async () => agent,
    resume: async () => agent,
    get: (id: string) => (id === (agent.agent as { id: string }).id ? agent.agent : undefined),
    list: () => [agent.agent],
  };
  const ctx = {
    get: (name: string) => (name === "agents" ? agentsService : undefined),
    on: () => () => {},
  };
  const cfg = defaultConfig();
  cfg.cardStreaming = false;
  cfg.storageDir = dir;
  const bridge = new DingTalkDSHBridge(ctx, cfg);
  if (connected) {
    (bridge as unknown as { credentials: unknown }).credentials = CREDENTIALS;
  }
  const entry: Live = { bridge, storageDir: dir, anyBridge: bridge as unknown as Live["anyBridge"] };
  live.push(entry);
  return entry;
}

function assistantEvent(text: string) {
  return {
    type: "assistant/message",
    seq: 1,
    time: Date.now(),
    data: { turn: 1, step: 1, message: { content: [{ type: "text", text }] } },
  };
}

function bindUser(store: Live["anyBridge"]["state"], sessionId: string): void {
  store.ensureUser("u1", "C:\\work");
  (store as unknown as { update(u: string, p: unknown): void }).update("u1", { sessionId });
}

/** Every text body the bridge actually sent (the first argv element). */
const texts = () => sendTextMessage.mock.calls.map((call) => String(call[0]));

beforeEach(() => {
  vi.clearAllMocks();
  sendTextMessage.mockResolvedValue(undefined);
  sendMediaMessage.mockResolvedValue(undefined);
});

afterEach(async () => {
  for (const entry of live.splice(0)) await entry.bridge.stop().catch(() => undefined);
});

describe("no credentials: drop outbound, do not park", () => {
  it("assistant/message does not send and does not grow outboundCache", () => {
    const { anyBridge } = makeBridge(makeMockAgent("s1"), false);
    bindUser(anyBridge.state, "s1");

    anyBridge.handleSessionEvent("s1", assistantEvent("离线期间生成的回复"));
    expect(sendTextMessage).not.toHaveBeenCalled();
    expect(anyBridge.outboundCache).toHaveLength(0);
  });

  it("logout discards queued outbound so a later inbound does not flush old replies", async () => {
    const { anyBridge } = makeBridge(makeMockAgent("s1"), true);
    bindUser(anyBridge.state, "s1");
    anyBridge.streamDown = true;
    await anyBridge.sendReply("u1", "登出前暂存的回复");
    expect(anyBridge.outboundCache.length).toBeGreaterThan(0);

    await anyBridge.logout();
    expect(anyBridge.outboundCache).toHaveLength(0);
  });
});

describe("Stream down: park then flush on recover", () => {
  it("parks assistant text while the connection is down and flushes when it returns", async () => {
    const { anyBridge } = makeBridge(makeMockAgent("s1"), true);
    bindUser(anyBridge.state, "s1");
    anyBridge.streamDown = true;

    anyBridge.handleSessionEvent("s1", assistantEvent("断开期间的回复"));
    await new Promise((r) => setImmediate(r));
    expect(sendTextMessage).not.toHaveBeenCalled();
    expect(anyBridge.outboundCache[0]?.text).toContain("断开期间的回复");

    anyBridge.markStreamUp();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(texts().some((t) => t.includes("断开期间的回复"))).toBe(true);
    expect(anyBridge.outboundCache).toHaveLength(0);
  });

  it("rejected credentials discard parked items instead of flushing later", async () => {
    const { anyBridge } = makeBridge(makeMockAgent("s1"), true);
    bindUser(anyBridge.state, "s1");
    anyBridge.streamDown = true;
    await anyBridge.sendReply("u1", "等恢复的回复");
    expect(anyBridge.outboundCache).toHaveLength(1);

    anyBridge.markCredentialsRejected("401");
    expect(anyBridge.outboundCache).toHaveLength(0);

    sendTextMessage.mockClear();
    anyBridge.markStreamUp();
    await new Promise((r) => setImmediate(r));
    expect(texts().some((t) => t.includes("等恢复的回复"))).toBe(false);
  });
});

describe("credentials present: send immediately", () => {
  it("assistant/message attempts sendTextMessage with the body first", async () => {
    const { anyBridge } = makeBridge(makeMockAgent("s1"), true);
    bindUser(anyBridge.state, "s1");

    anyBridge.handleSessionEvent("s1", assistantEvent("重启后的回复"));
    await new Promise((r) => setImmediate(r));
    expect(sendTextMessage).toHaveBeenCalledTimes(1);
    const call = sendTextMessage.mock.calls[0]! as [string, unknown];
    expect(String(call[0])).toContain("重启后的回复");
    // The second argument is the send context (credentials + reply route).
    expect(call[1]).toMatchObject({ robotCode: "ding-robot" });
  });
});

describe("outbound cache cap", () => {
  it("at the soft cap the whole queue is force-flushed instead of dropping the oldest", async () => {
    const { anyBridge } = makeBridge(makeMockAgent("s1"), true);
    for (let i = 0; i < MAX_OUTBOUND_QUEUE; i++) {
      await anyBridge.parkOutbound("u1", { kind: "text", text: "msg-" + i });
    }
    expect(anyBridge.outboundCache).toHaveLength(MAX_OUTBOUND_QUEUE);
    expect(texts()).toEqual([]);

    // Crossing the cap must not discard the oldest item: it is SENT.
    await anyBridge.parkOutbound("u1", { kind: "text", text: "msg-over-cap" });
    expect(texts()[0]).toBe("msg-0");
    expect(texts()).toHaveLength(MAX_OUTBOUND_QUEUE);
    expect(anyBridge.outboundCache).toHaveLength(1);
    expect(anyBridge.outboundCache[0]!.text).toBe("msg-over-cap");
  });
});
