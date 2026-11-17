/**
 * A logout / credential change is a NEW bot identity: the single-peer lock
 * must be released, or the new account's first message is dropped with
 * "ignore inbound (single-user peer is <old>)".
 *
 * (The old flow re-scanned a QR code; DingTalk has no scan step — the
 * equivalent trigger is \`logout()\` and a fresh credentials pair.)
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
import { ConfigStore } from "../src/config-store.js";
import { StateStore } from "../src/state.js";
import { inboundText } from "./helpers/dingtalk.js";

const CREDENTIALS = {
  clientId: "ding-client",
  clientSecret: "ding-secret",
  robotCode: "ding-robot",
  cardTemplateId: "tpl-test",
};

const live: DingTalkDSHBridge[] = [];

function makeMockAgent(id: string) {
  const received: Array<{ content: unknown }> = [];
  return {
    agent: {
      id,
      status: "idle",
      options: { provider: "deepseek", model: "deepseek-chat" },
      followup: (message: { content: unknown }) => received.push(message),
      steer: () => {},
      cancel: () => {},
      whenIdle: async () => {},
    },
    received,
  };
}

type Harness = {
  bridge: DingTalkDSHBridge;
  received: Array<{ content: unknown }>;
  dir: string;
  anyBridge: {
    peerUserId: string | null;
    state: { all(): Array<{ userId: string; silent?: boolean }>; ensureUser(u: string, c: string): unknown };
    handleMessage(message: unknown): Promise<void>;
    start(): Promise<void>;
    logout(): Promise<{ ok: boolean; message: string }>;
    getStatus(): { config?: { workSteps?: string }; users: Array<{ silent?: boolean }> };
    updateConfig(patch: { workSteps?: string }): Promise<{ config: Record<string, unknown> }>;
  };
};

function makeBridge(options: { connected?: boolean; dir?: string; store?: ConfigStore } = {}): Harness {
  const dir = options.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "dsh-dingtalk-relogin-"));
  const mock = makeMockAgent("s1");
  const agentsService = {
    create: async () => mock,
    resume: async () => mock,
    get: (id: string) => (id === mock.agent.id ? mock.agent : undefined),
    list: () => [mock.agent],
  };
  const ctx = {
    get: (name: string) => (name === "agents" ? agentsService : undefined),
    on: () => () => {},
  };
  const store = options.store;
  const cfg = store ? store.resolve(defaultConfig()) : defaultConfig();
  cfg.cardStreaming = false;
  cfg.storageDir = dir;
  cfg.mergeSilenceMs = 0;
  const bridge = new DingTalkDSHBridge(ctx, cfg, undefined, store);
  if (options.connected !== false) {
    (bridge as unknown as { credentials: unknown }).credentials = CREDENTIALS;
  }
  live.push(bridge);
  return { bridge, received: mock.received, dir, anyBridge: bridge as unknown as Harness["anyBridge"] };
}

beforeEach(() => {
  vi.clearAllMocks();
  sendTextMessage.mockResolvedValue(undefined);
});

afterEach(async () => {
  for (const bridge of live.splice(0)) await bridge.stop().catch(() => undefined);
});

describe("logout / credential change unlocks the single-user peer", () => {
  it("logout forgets the old DingTalk user so a new account is accepted", async () => {
    const { anyBridge, received } = makeBridge();
    await anyBridge.handleMessage(inboundText("你好", { senderId: "old-user", messageId: "m-1" }));
    expect(anyBridge.peerUserId).toBe("old-user");
    expect(received).toHaveLength(1);

    await anyBridge.logout();
    expect(anyBridge.peerUserId).toBeNull();
    expect(anyBridge.state.all()).toEqual([]);

    // The settings page saves a fresh credentials pair; the next message
    // becomes the new peer instead of being dropped.
    (live[live.length - 1] as unknown as { credentials: unknown }).credentials = CREDENTIALS;
    await anyBridge.handleMessage(inboundText("你好", { senderId: "new-user", messageId: "m-2" }));
    expect(anyBridge.peerUserId).toBe("new-user");
    expect(received).toHaveLength(2);
    expect(anyBridge.state.all().map((u) => u.userId)).toEqual(["new-user"]);
  });

  it("start without credentials does not re-lock the previous peer from state.json", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-dingtalk-relogin-"));
    new StateStore(dir).ensureUser("old-user", "C:\\work");

    const { anyBridge, received } = makeBridge({ connected: false, dir });
    await anyBridge.start();
    expect(anyBridge.peerUserId).toBeNull();
    expect(anyBridge.state.all()).toEqual([]);

    (live[live.length - 1] as unknown as { credentials: unknown }).credentials = CREDENTIALS;
    await anyBridge.handleMessage(inboundText("你好", { senderId: "new-user", messageId: "m-3" }));
    expect(anyBridge.peerUserId).toBe("new-user");
    expect(received).toHaveLength(1);
  });
});

describe("work steps mode survives a credential change", () => {
  it("keeps the global workSteps value and applies it to the new peer", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-dingtalk-relogin-"));
    const store = new ConfigStore(dir);
    const { anyBridge, received } = makeBridge({ dir, store });

    const saved = await anyBridge.updateConfig({ workSteps: "concise" });
    expect(saved.config.workSteps).toBe("concise");
    expect(anyBridge.getStatus().config?.workSteps).toBe("concise");
    expect(anyBridge.getStatus().users).toEqual([]);

    await anyBridge.logout();
    expect(anyBridge.getStatus().config?.workSteps).toBe("concise");

    (live[live.length - 1] as unknown as { credentials: unknown }).credentials = CREDENTIALS;
    await anyBridge.handleMessage(inboundText("你好", { senderId: "new-user", messageId: "m-4" }));
    expect(received).toHaveLength(1);
    expect(anyBridge.state.all()[0]?.userId).toBe("new-user");
    // The new peer inherits the global mode, not a per-user preference.
    expect(anyBridge.state.all()[0]?.silent).toBe(true);
    // The mode itself is global config (`/status` reads it), not a per-user
    // preference: it is still "concise" after the identity change.
    expect(anyBridge.getStatus().config?.workSteps).toBe("concise");
  });

  it("migrates a legacy per-user silent flag into workSteps", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-dingtalk-silent-mig-"));
    try {
      const state = new StateStore(dir);
      state.ensureUser("old-user", "C:\\work");
      state.update("old-user", { silent: true });

      const store = new ConfigStore(dir);
      const cfg = store.resolve(defaultConfig());
      cfg.storageDir = dir;
      const bridge = new DingTalkDSHBridge({ get: () => undefined, on: () => () => {} }, cfg, undefined, store);
      live.push(bridge);
      expect((bridge as unknown as { config: { workSteps: string } }).config.workSteps).toBe("concise");
      expect(new ConfigStore(dir).stored().workSteps).toBe("concise");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
