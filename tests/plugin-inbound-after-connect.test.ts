/**
 * Regression: callbacks that arrive AFTER the Stream start() promise resolved
 * must reach the bridge.
 *
 * `start()` resolves on socket open, while callbacks arrive minutes later. The
 * connection guard used to be cleared in `finally`, so every callback was
 * dropped as "stale connection": the panel said 已连接, `messagesReceived`
 * grew, and no user was ever bound.
 */

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { Readable } from "node:stream";

const streamOptions: Array<Record<string, unknown>> = [];
const status = {
  state: "connected",
  connected: true,
  registered: true,
  messagesReceived: 0,
  duplicatesDropped: 0,
  frames: { system: 1, callback: 0, event: 0, other: 0 },
  lastConnectedAt: new Date().toISOString(),
  lastCallbackAt: null,
  lastFrameAt: new Date().toISOString(),
  lastTopic: "REGISTERED",
  lastError: null,
  reconnectAttempts: 0,
};

vi.mock("../src/dingtalk/stream.js", () => ({
  DingTalkStream: class {
    constructor(options: Record<string, unknown>) {
      streamOptions.push(options);
    }
    async start(): Promise<void> {}
    async stop(): Promise<void> {}
    status(): unknown {
      return status;
    }
  },
}));

vi.mock("../src/dingtalk/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/dingtalk/api.js")>();
  const { fakeDingTalkApi } = await import("./helpers/dingtalk.js");
  return { ...actual, createDingTalkApi: () => fakeDingTalkApi };
});

vi.mock("../src/dingtalk/send.js", () => ({
  sendTextMessage: vi.fn(async () => undefined),
  sendMediaMessage: vi.fn(async () => undefined),
  splitText: (text: string, max: number) => (text.length <= max ? [text] : [text.slice(0, max)]),
}));

import { DingTalkDSHBridge } from "../src/bridge/bridge.js";
import { defaultConfig } from "../src/config.js";

const CREDENTIALS = {
  clientId: "ding-client",
  clientSecret: "ding-secret",
  robotCode: "ding-robot",
  cardTemplateId: "tpl-test",
};

let dir = "";

function makeBridge() {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-dingtalk-after-connect-"));
  const received: unknown[] = [];
  const agent = {
    id: "s-after-connect",
    status: "idle",
    options: { provider: "deepseek", model: "deepseek-chat" },
    followup: (message: unknown) => received.push(message),
    steer: () => {},
    cancel: () => {},
    whenIdle: async () => {},
  };
  const agentsService = {
    create: async () => ({ agent }),
    resume: async () => ({ agent }),
    get: (id: string) => (id === agent.id ? agent : undefined),
    list: () => [agent],
  };
  const ctx = { get: (name: string) => (name === "agents" ? agentsService : undefined), on: () => () => {} };
  const cfg = defaultConfig();
  cfg.storageDir = dir;
  cfg.cardStreaming = false;
  const bridge = new DingTalkDSHBridge(ctx, cfg);
  (bridge as unknown as { credentials: unknown }).credentials = CREDENTIALS;
  return { bridge, received };
}

afterEach(() => {
  streamOptions.length = 0;
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

describe("inbound after connect", () => {
  it("processes a callback that arrives after start() resolved", async () => {
    const { bridge, received } = makeBridge();
    const internal = bridge as unknown as {
      startStream(): Promise<void>;
      getStatus(): Record<string, unknown>;
      stop(): Promise<void>;
    };
    await internal.startStream();
    // Callbacks arrive LONG after start() resolved; let the start chain's
    // continuations run first so a guard cleared in `finally` would bite.
    await new Promise((resolve) => setImmediate(resolve));
    expect(streamOptions).toHaveLength(1);

    const onMessage = streamOptions[0]!.onMessage as (payload: unknown) => void;
    onMessage({
      msgId: "msg-after-connect",
      senderStaffId: "staff-1",
      senderNick: "RAiN",
      createAt: Date.now(),
      conversationType: "1",
      conversationId: "cid-1",
      sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=x",
      sessionWebhookExpiresAt: Date.now() + 600_000,
      msgtype: "text",
      text: { content: "你好" },
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(received).toHaveLength(1);
    const status = internal.getStatus() as { users?: Array<{ userId: string }> };
    expect(status.users?.map((user) => user.userId)).toEqual(["staff-1"]);
    await internal.stop();
  });
});
