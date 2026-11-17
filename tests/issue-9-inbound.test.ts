/**
 * Inbound identity / replay handling on the bridge's own entry point.
 *
 * DingTalk re-delivers a callback it thinks was not acknowledged, and the
 * Stream client also redelivers, so the bridge reserves the (sender, msgId)
 * key BEFORE its first await: concurrent copies cannot create an agent twice,
 * run a command twice, or forward the same turn twice. The Stream-level
 * redelivery is covered by dingtalk-stream.test.ts; this file covers the
 * bridge-side key.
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
  received: unknown[];
  dir: string;
};

const live: DingTalkDSHBridge[] = [];

function makeBridge(): Harness {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-dingtalk-inbound-"));
  const received: unknown[] = [];
  const agent = {
    id: "s1",
    status: "idle",
    options: { provider: "deepseek", model: "deepseek-chat" },
    followup: (message: unknown) => received.push(message),
    steer: () => {},
    cancel: () => {},
    whenIdle: async () => {},
  };
  const agentsService = {
    // The host's create/resume return an AgentHandle ({ agent }).
    create: async () => ({ agent }),
    resume: async () => ({ agent }),
    get: (id: string) => (id === agent.id ? agent : undefined),
    list: () => [agent],
  };
  const ctx = {
    get: (name: string) => (name === "agents" ? agentsService : undefined),
    on: () => () => {},
  };
  const cfg = defaultConfig();
  cfg.cardStreaming = false;
  cfg.storageDir = dir;
  cfg.mergeSilenceMs = 0;
  const bridge = new DingTalkDSHBridge(ctx, cfg);
  (bridge as unknown as { credentials: unknown }).credentials = CREDENTIALS;
  live.push(bridge);
  return { bridge, received, dir };
}

const asInbound = (bridge: DingTalkDSHBridge) => bridge as unknown as {
  handleMessage(message: unknown): Promise<void>;
  peerUserId: string | null;
  state: { all(): Array<{ userId: string }> };
  logout(): Promise<{ ok: boolean; message: string }>;
};

beforeEach(() => {
  vi.clearAllMocks();
  sendTextMessage.mockResolvedValue(undefined);
});

afterEach(async () => {
  for (const bridge of live.splice(0)) await bridge.stop().catch(() => undefined);
});

describe("inbound replay identity", () => {
  it("delivers three concurrent copies of one message exactly once", async () => {
    const { bridge, received } = makeBridge();
    const inbound = asInbound(bridge);
    const copies = [0, 1, 2].map(() => inboundText("你好", { messageId: "dup-1" }));

    await Promise.all(copies.map((message) => inbound.handleMessage(message)));
    expect(received).toHaveLength(1);
  });

  it("suppresses a sequential replay of the same msgId", async () => {
    const { bridge, received } = makeBridge();
    const inbound = asInbound(bridge);
    await inbound.handleMessage(inboundText("你好", { messageId: "dup-2" }));
    await inbound.handleMessage(inboundText("你好", { messageId: "dup-2" }));
    expect(received).toHaveLength(1);
  });

  it("keeps equal text from different msgIds, and dedupes nothing without an id", async () => {
    const { bridge, received } = makeBridge();
    const inbound = asInbound(bridge);
    await inbound.handleMessage(inboundText("同一句话", { messageId: "a-1" }));
    await inbound.handleMessage(inboundText("同一句话", { messageId: "a-2" }));
    expect(received).toHaveLength(2);

    const withoutId = inboundText("没有 id");
    delete (withoutId as { id?: string }).id;
    await inbound.handleMessage(withoutId);
    await inbound.handleMessage(withoutId);
    expect(received).toHaveLength(4);
  });

  it("deduplicates a command before it can execute its side effects", async () => {
    const { bridge } = makeBridge();
    const inbound = asInbound(bridge);
    await inbound.handleMessage(inboundText("/status", { messageId: "cmd-1" }));
    await inbound.handleMessage(inboundText("/status", { messageId: "cmd-1" }));
    expect(sendTextMessage).toHaveBeenCalledTimes(1);
  });

  it("clears replay identities on logout", async () => {
    const { bridge, received } = makeBridge();
    const inbound = asInbound(bridge);
    await inbound.handleMessage(inboundText("登出前", { messageId: "logout-1" }));
    expect(received).toHaveLength(1);

    await inbound.logout();
    (bridge as unknown as { credentials: unknown }).credentials = CREDENTIALS;
    await inbound.handleMessage(inboundText("登出后", { messageId: "logout-1" }));
    expect(received).toHaveLength(2);
    expect(inbound.peerUserId).toBe("u1");
  });
});
