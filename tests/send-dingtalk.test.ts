/**
 * `send_dingtalk` — the agent-initiated push tool.
 *
 * The recipient is resolved from the CALLING session's binding, falling back to
 * the first known DingTalk user (single-user deployments are the norm). A push
 * goes through the same durable FIFO as assistant replies, so anything that
 * cannot be delivered right now is queued (and `/next` flushes it) instead of
 * being lost; only an unreadable `file_path` fails immediately.
 *
 * The old `send_wechat` tool name, its 10-message gateway window and its
 * token/relogin errors no longer exist — DingTalk has neither.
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

vi.mock("../src/dingtalk/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/dingtalk/api.js")>();
  const { fakeDingTalkApi } = await import("./helpers/dingtalk.js");
  return { ...actual, createDingTalkApi: () => fakeDingTalkApi };
});

import { DingTalkDSHBridge } from "../src/bridge/bridge.js";
import { defaultConfig } from "../src/config.js";
import { inboundText } from "./helpers/dingtalk.js";

const CREDENTIALS = {
  clientId: "ding-client",
  clientSecret: "ding-secret",
  robotCode: "ding-robot",
  cardTemplateId: "tpl-test",
};

type Harness = {
  bridge: DingTalkDSHBridge;
  dir: string;
  anyBridge: {
    state: {
      ensureUser(u: string, c: string): unknown;
      update(u: string, p: unknown): void;
    };
    credentials: unknown;
    streamDown: boolean;
    outboundCache: Array<{ kind: string; text?: string }>;
    handleMessage(message: unknown): Promise<void>;
  };
};

const live: DingTalkDSHBridge[] = [];

function makeBridge(options: { connected?: boolean } = {}): Harness {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-dingtalk-send-"));
  const ctx = { get: () => undefined, on: () => () => {} };
  const cfg = defaultConfig();
  cfg.cardStreaming = false;
  cfg.storageDir = dir;
  cfg.mergeSilenceMs = 0;
  const bridge = new DingTalkDSHBridge(ctx, cfg);
  const anyBridge = bridge as unknown as Harness["anyBridge"];
  if (options.connected !== false) anyBridge.credentials = CREDENTIALS;
  live.push(bridge);
  return { bridge, dir, anyBridge };
}

const texts = () => sendTextMessage.mock.calls.map((call) => String(call[0]));

beforeEach(() => {
  vi.clearAllMocks();
  sendTextMessage.mockResolvedValue(undefined);
  sendMediaMessage.mockResolvedValue(undefined);
});

afterEach(async () => {
  for (const bridge of live.splice(0)) await bridge.stop().catch(() => undefined);
});

function bind(bridge: Harness, sessionId = "s1", cwd = bridge.dir): void {
  bridge.anyBridge.state.ensureUser("u1", cwd);
  bridge.anyBridge.state.update("u1", { sessionId });
}

describe("send_dingtalk: bound session", () => {
  it("sends text to the user bound to the calling session", async () => {
    const harness = makeBridge();
    bind(harness);
    const result = await harness.bridge.handleSendDingTalk("s1", { text: "构建完成" });
    expect(result.ok).toBe(true);
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toContain("构建完成");
  });

  it("sends a file via sendMediaMessage when file_path is provided", async () => {
    const harness = makeBridge();
    bind(harness);
    const file = path.join(harness.dir, "report.txt");
    fs.writeFileSync(file, "payload");

    const result = await harness.bridge.handleSendDingTalk("s1", { file_path: file });
    expect(result.ok).toBe(true);
    expect(sendMediaMessage).toHaveBeenCalledTimes(1);
    const [kind, bytes, fileName] = sendMediaMessage.mock.calls[0]! as [string, Buffer, string, unknown];
    expect(kind).toBe("file");
    expect(Buffer.isBuffer(bytes)).toBe(true);
    expect(fileName).toContain("report.txt");
    expect(sendTextMessage).not.toHaveBeenCalled();
  });

  it("returns ok:false for a file_path that does not exist, touching no cache", async () => {
    const harness = makeBridge();
    bind(harness);
    const result = await harness.bridge.handleSendDingTalk("s1", { file_path: path.join(harness.dir, "nope.txt") });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("file not found");
    expect(sendMediaMessage).not.toHaveBeenCalled();
    expect(harness.anyBridge.outboundCache).toHaveLength(0);
  });
});

describe("send_dingtalk: recipient resolution", () => {
  it("an unbound session falls back to the first known user", async () => {
    const harness = makeBridge();
    harness.anyBridge.state.ensureUser("u1", harness.dir);
    const result = await harness.bridge.handleSendDingTalk("some-other-agent", { text: "后台完成" });
    expect(result.ok).toBe(true);
    expect(texts()[0]).toContain("后台完成");
  });

  it("returns a clear error when no user has ever interacted", async () => {
    const harness = makeBridge();
    const result = await harness.bridge.handleSendDingTalk("s1", { text: "hi" });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("还没有用户通过钉钉");
    expect(sendTextMessage).not.toHaveBeenCalled();
  });

  it("returns an error when neither text nor file_path is provided", async () => {
    const harness = makeBridge();
    bind(harness);
    const result = await harness.bridge.handleSendDingTalk("s1", {});
    expect(result.ok).toBe(false);
    expect(result.message).toContain("provide either text or file_path");
  });

  it("refuses to send while the credentials are missing", async () => {
    const harness = makeBridge({ connected: false });
    bind(harness);
    const result = await harness.bridge.handleSendDingTalk("s1", { text: "hi" });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("钉钉凭据未配置");
  });
});

describe("send_dingtalk: the shared durable queue", () => {
  it("queues while the Stream is down and reports it as taken over", async () => {
    const harness = makeBridge();
    bind(harness);
    harness.anyBridge.streamDown = true;

    const result = await harness.bridge.handleSendDingTalk("s1", { text: "待补发" });
    expect(result.ok).toBe(true);
    expect(result.message).toContain("queued");
    expect(sendTextMessage).not.toHaveBeenCalled();
    expect(harness.anyBridge.outboundCache.some((item) => item.text?.includes("待补发"))).toBe(true);
  });

  it("/next flushes the queued push through the same send path", async () => {
    const harness = makeBridge();
    bind(harness);
    harness.anyBridge.streamDown = true;
    await harness.bridge.handleSendDingTalk("s1", { text: "恢复后补发" });
    expect(sendTextMessage).not.toHaveBeenCalled();

    harness.anyBridge.streamDown = false;
    await harness.anyBridge.handleMessage(inboundText("/next", { messageId: "next-1" }));
    await new Promise((r) => setImmediate(r));
    expect(texts().some((t) => t.includes("恢复后补发"))).toBe(true);
  });
});
