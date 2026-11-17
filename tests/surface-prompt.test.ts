/**
 * Dynamic DingTalk surface prompt — per-message-source tracking.
 *
 * The `dsh-dingtalk-surface` prompt section is global and its text is
 * evaluated per assembly from the bridge's per-session message-source map:
 * the section shows the DingTalk prompt exactly while the session's last user
 * message came from DingTalk, and hides it (empty string, filtered by
 * renderPrompt) while GUI messages drive the session — for ANY session,
 * old or new, GUI- or DingTalk-created.
 *
 * These tests cover the bridge-side source tracking (markDingTalkMessage /
 * markSessionSource / surfaceSourceFor) and the followup message-id echo
 * matching that tells DingTalk-injected messages apart from GUI-typed ones.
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
import { createUserMessage } from "../src/dsh/messages.js";

function makeMockAgent(id: string) {
  const received: Array<{ content: unknown; source: unknown; id?: string }> = [];
  return {
    agent: {
      id,
      status: "idle",
      options: { provider: "deepseek", model: "deepseek-chat" },
      followup: (m: { content: unknown; source: unknown; id?: string }) => received.push(m),
      steer: () => {},
      cancel: () => {},
      whenIdle: async () => {},
    },
    received,
  };
}

function makeBridge(agent: { agent: unknown; received: unknown[] }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-wx-surf-"));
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
  // Merge window off (0ms): these cases observe the message-source marker on
  // the very message that produced it, not after a silence window.
  cfg.mergeSilenceMs = 0;
  const bridge = new DingTalkDSHBridge(ctx, cfg);
  (bridge as unknown as { credentials: unknown }).credentials = { clientId: "ding-client", clientSecret: "ding-secret", robotCode: "ding-robot", cardTemplateId: "tpl-test" };
  return bridge;
}

function dingtalkTextMessage(text: string) {
  return inboundText(text);
}

describe("createUserMessage mints its own id", () => {
  it("mints a fresh UUID and user role", () => {
    const message = createUserMessage({
      content: [{ type: "text", text: "hi" }],
      source: { kind: "user" },
    });
    expect(message.id).toBeTruthy();
    expect(message.role).toBe("user");
  });

  it("mints a distinct id on every call", () => {
    const a = createUserMessage({
      content: [{ type: "text", text: "hi" }],
      source: { kind: "user" },
    });
    const b = createUserMessage({
      content: [{ type: "text", text: "hi" }],
      source: { kind: "user" },
    });
    expect(a.id).not.toBe(b.id);
  });
});

describe("message-source tracking (dynamic surface prompt)", () => {
  let bridge: DingTalkDSHBridge;
  let mock: ReturnType<typeof makeMockAgent>;

  beforeEach(() => {
    vi.clearAllMocks();
    mock = makeMockAgent("wx-s1");
    bridge = makeBridge(mock);
  });

  it("forwarding a DingTalk message marks the session 'dingtalk' and records the message id", async () => {
    const anyBridge = bridge as unknown as {
      handleMessage(m: unknown): Promise<void>;
      state: { ensureUser(u: string, c: string): unknown; getUser(u: string): { sessionId: string } };
      surfaceSourceFor(s: string): string | undefined;
    };
    await anyBridge.handleMessage(dingtalkTextMessage("你好"));
    const sessionId = anyBridge.state.getUser("u1").sessionId;
    expect(sessionId).toBeTruthy();
    expect(anyBridge.surfaceSourceFor(sessionId)).toBe("dingtalk");

    // The followup carried a minted id recorded for echo matching later.
    const sent = mock.received[0] as { id?: string };
    expect(sent.id).toBeTruthy();
    const ids = (bridge as unknown as { dingTalkMessageIds: Map<string, number> }).dingTalkMessageIds;
    expect(ids.has(sent.id!)).toBe(true);
  });

  it("an agent/inbox/spliced next-turn enqueue marks the session BEFORE assembly", () => {
    const anyBridge = bridge as unknown as {
      state: { ensureUser(u: string, c: string): unknown; update(u: string, p: unknown): void };
      handleSessionEvent(s: string, e: unknown): void;
      surfaceSourceFor(s: string): string | undefined;
    };
    anyBridge.state.ensureUser("u1", "C:\\work");
    anyBridge.state.update("u1", { sessionId: "wx-s1" });

    // Session was wechat-marked before; a GUI followup enqueues a next-turn
    // message with a non-wx id → the marker flips to gui at enqueue time,
    // which is BEFORE the agent assembles its prompt (preStep).
    anyBridge.handleSessionEvent("wx-s1", {
      type: "agent/inbox/spliced",
      seq: 2,
      time: Date.now(),
      data: {
        target: "next-turn",
        start: 0,
        removedCount: 0,
        inserted: [{ id: "00000000-0000-4000-8000-000000000000", role: "user" }],
      },
    });
    expect(anyBridge.surfaceSourceFor("wx-s1")).toBe("gui");
  });

  it("a next-turn splice with a recorded DingTalk message id keeps the session 'dingtalk'", () => {
    const anyBridge = bridge as unknown as {
      state: { ensureUser(u: string, c: string): unknown; update(u: string, p: unknown): void };
      handleSessionEvent(s: string, e: unknown): void;
      surfaceSourceFor(s: string): string | undefined;
      markDingTalkMessage(id: string): void;
    };
    anyBridge.state.ensureUser("u1", "C:\\work");
    anyBridge.state.update("u1", { sessionId: "wx-s1" });
    anyBridge.markDingTalkMessage("wx-recorded-abc123");
    anyBridge.handleSessionEvent("wx-s1", {
      type: "agent/inbox/spliced",
      seq: 7,
      time: Date.now(),
      data: {
        target: "next-turn",
        start: 0,
        removedCount: 0,
        inserted: [{ id: "wx-recorded-abc123", role: "user" }],
      },
    });
    expect(anyBridge.surfaceSourceFor("wx-s1")).toBe("dingtalk");
  });

  it("next-step splices (steer/inject) do not change the source marker", () => {
    const anyBridge = bridge as unknown as {
      state: { ensureUser(u: string, c: string): unknown; update(u: string, p: unknown): void };
      handleSessionEvent(s: string, e: unknown): void;
      surfaceSourceFor(s: string): string | undefined;
    };
    anyBridge.state.ensureUser("u1", "C:\\work");
    anyBridge.state.update("u1", { sessionId: "wx-s1" });
    (bridge as unknown as { markDingTalkMessage(id: string): void }).markDingTalkMessage("wx-recorded-xyz");
    // DingTalk-marked first.
    anyBridge.handleSessionEvent("wx-s1", {
      type: "agent/inbox/spliced",
      seq: 8,
      time: Date.now(),
      data: {
        target: "next-turn",
        start: 0,
        removedCount: 0,
        inserted: [{ id: "wx-recorded-xyz", role: "user" }],
      },
    });
    expect(anyBridge.surfaceSourceFor("wx-s1")).toBe("dingtalk");
    // An agent-internal next-step injection must NOT flip it.
    anyBridge.handleSessionEvent("wx-s1", {
      type: "agent/inbox/spliced",
      seq: 9,
      time: Date.now(),
      data: {
        target: "next-step",
        start: 0,
        removedCount: 0,
        inserted: [{ id: "internal-inject", role: "user" }],
      },
    });
    expect(anyBridge.surfaceSourceFor("wx-s1")).toBe("dingtalk");
  });

  it("a GUI-typed user/message (id not from DingTalk) marks the session 'gui'", () => {
    const anyBridge = bridge as unknown as {
      state: { ensureUser(u: string, c: string): unknown; update(u: string, p: unknown): void };
      handleSessionEvent(s: string, e: unknown): void;
      surfaceSourceFor(s: string): string | undefined;
    };
    anyBridge.state.ensureUser("u1", "C:\\work");
    anyBridge.state.update("u1", { sessionId: "wx-s1" });

    // DingTalk first, then GUI types in the same session.
    anyBridge.handleSessionEvent("wx-s1", {
      type: "user/message",
      seq: 3,
      time: Date.now(),
      data: {
        id: "some-gui-message-id",
        role: "user",
        content: [{ type: "text", text: "from the GUI chat box" }],
        source: { kind: "user" },
      },
    });
    expect(anyBridge.surfaceSourceFor("wx-s1")).toBe("gui");
  });

  it("the DingTalk echo (recorded message id) keeps 'dingtalk' — even replayed", async () => {
    const anyBridge = bridge as unknown as {
      handleMessage(m: unknown): Promise<void>;
      state: { ensureUser(u: string, c: string): unknown; update(u: string, p: unknown): void; getUser(u: string): { sessionId: string } };
      handleSessionEvent(s: string, e: unknown): void;
      surfaceSourceFor(s: string): string | undefined;
    };
    await anyBridge.handleMessage(dingtalkTextMessage("钉钉消息"));
    const sessionId = anyBridge.state.getUser("u1").sessionId;
    expect(anyBridge.surfaceSourceFor(sessionId)).toBe("dingtalk");

    const sent = mock.received[0] as { id?: string };
    expect(sent.id).toBeTruthy();
    // The session/event echo arrives asynchronously with the same id.
    anyBridge.handleSessionEvent(sessionId, {
      type: "user/message",
      seq: 4,
      time: Date.now(),
      data: {
        id: sent.id,
        role: "user",
        content: [{ type: "text", text: "钉钉消息" }],
        source: { kind: "user" },
      },
    });
    // Still wechat (id was recorded at followup time).
    expect(anyBridge.surfaceSourceFor(sessionId)).toBe("dingtalk");
    // A replayed echo with the same id also keeps wechat. Re-record
    // because the first echo consumes the one-shot membership.
    (bridge as unknown as { markDingTalkMessage(id: string): void }).markDingTalkMessage(sent.id!);
    anyBridge.handleSessionEvent(sessionId, {
      type: "user/message",
      seq: 5,
      time: Date.now(),
      data: {
        id: sent.id, // replayed echo — same recorded id
        role: "user",
        content: [{ type: "text", text: "钉钉消息" }],
        source: { kind: "user" },
      },
    });
    expect(anyBridge.surfaceSourceFor(sessionId)).toBe("dingtalk");
    // A genuine GUI message (plain UUID id) flips it to gui.
    anyBridge.handleSessionEvent(sessionId, {
      type: "user/message",
      seq: 6,
      time: Date.now(),
      data: {
        id: "00000000-0000-4000-8000-000000000000",
        role: "user",
        content: [{ type: "text", text: "from GUI" }],
        source: { kind: "user" },
      },
    });
    expect(anyBridge.surfaceSourceFor(sessionId)).toBe("gui");
  });

  it("a user/message without an id (unknown surface) marks 'gui'", () => {
    const anyBridge = bridge as unknown as {
      state: { ensureUser(u: string, c: string): unknown; update(u: string, p: unknown): void };
      handleSessionEvent(s: string, e: unknown): void;
      surfaceSourceFor(s: string): string | undefined;
    };
    anyBridge.state.ensureUser("u1", "C:\\work");
    anyBridge.state.update("u1", { sessionId: "wx-s1" });
    anyBridge.handleSessionEvent("wx-s1", {
      type: "user/message",
      seq: 6,
      time: Date.now(),
      data: {
        role: "user",
        content: [{ type: "text", text: "no id" }],
        source: { kind: "user" },
      },
    });
    expect(anyBridge.surfaceSourceFor("wx-s1")).toBe("gui");
  });

  it("sessions with no user message yet have no marker (prompt hidden)", () => {
    const anyBridge = bridge as unknown as { surfaceSourceFor(s: string): string | undefined };
    expect(anyBridge.surfaceSourceFor("never-touched")).toBeUndefined();
  });

  it("a pure-deletion next-turn splice (the agent-loop's claim) does NOT overwrite the marker", () => {
    // Regression: the agent-loop emits TWO `agent/inbox/spliced` events per
    // followup. The first (enqueue, inserted=[wx-msg-...]) correctly sets
    // the marker to "dingtalk". The second (inbox.claim pulling the message
    // out of next-turn for processing, inserted=[]) used to overwrite it
    // with "gui" because the handler treated an empty `inserted` array the
    // same as "no wx-msg- prefix → gui". Prompt assembly then read "gui"
    // and hid the DingTalk surface prompt for every turn.
    const anyBridge = bridge as unknown as {
      state: { ensureUser(u: string, c: string): unknown; update(u: string, p: unknown): void };
      handleSessionEvent(s: string, e: unknown): void;
      surfaceSourceFor(s: string): string | undefined;
      markDingTalkMessage(id: string): void;
    };
    anyBridge.state.ensureUser("u1", "C:\\work");
    anyBridge.state.update("u1", { sessionId: "wx-s1" });
    anyBridge.markDingTalkMessage("wx-recorded-claim-test");

    // Enqueue — what `forwardToAgent` + the inbox.append splice look like.
    anyBridge.handleSessionEvent("wx-s1", {
      type: "agent/inbox/spliced",
      seq: 1,
      time: Date.now(),
      data: {
        target: "next-turn",
        start: 0,
        removedCount: 0,
        inserted: [{ id: "wx-recorded-claim-test", role: "user" }],
      },
    });
    expect(anyBridge.surfaceSourceFor("wx-s1")).toBe("dingtalk");

    // Claim — what the agent-loop's inbox.claim emits: same target, but
    // removedCount=1 with inserted=[] (pure deletion). Must NOT flip the
    // marker; this is the regression case.
    anyBridge.handleSessionEvent("wx-s1", {
      type: "agent/inbox/spliced",
      seq: 2,
      time: Date.now(),
      data: {
        target: "next-turn",
        start: 0,
        removedCount: 1,
        inserted: [],
      },
    });
    expect(anyBridge.surfaceSourceFor("wx-s1")).toBe("dingtalk");

    // A subsequent GUI-typed splice still flips it, proving the marker is
    // still mutable through this channel — the fix is "skip pure
    // deletions", not "freeze the marker on next-turn".
    anyBridge.handleSessionEvent("wx-s1", {
      type: "agent/inbox/spliced",
      seq: 3,
      time: Date.now(),
      data: {
        target: "next-turn",
        start: 0,
        removedCount: 0,
        inserted: [{ id: "18454289-7187-4009-8000-000000000000", role: "user" }],
      },
    });
    expect(anyBridge.surfaceSourceFor("wx-s1")).toBe("gui");
  });

  it("records the DingTalk id BEFORE followup's synchronous inbox splice (DSH 0.1.2 race)", async () => {
    // Regression: createUserMessage mints the id, then agent.followup
    // synchronously emits agent/inbox/spliced. If markDingTalkMessage runs
    // AFTER followup returns, the splice handler sees an unknown id and
    // overwrites the just-set "dingtalk" marker with "gui" — prompt
    // assembly then hides the surface prompt for every DingTalk turn.
    const anyBridge = bridge as unknown as {
      handleMessage(m: unknown): Promise<void>;
      handleSessionEvent(s: string, e: unknown): void;
      state: { getUser(u: string): { sessionId: string } };
      surfaceSourceFor(s: string): string | undefined;
    };
    mock.agent.followup = (m: { content: unknown; source: unknown; id?: string }) => {
      mock.received.push(m);
      const sessionId = anyBridge.state.getUser("u1").sessionId;
      anyBridge.handleSessionEvent(sessionId, {
        type: "agent/inbox/spliced",
        seq: 1,
        time: Date.now(),
        data: {
          target: "next-turn",
          start: 0,
          removedCount: 0,
          inserted: [{ id: m.id, role: "user" }],
        },
      });
    };

    await anyBridge.handleMessage(dingtalkTextMessage("你好"));
    const sessionId = anyBridge.state.getUser("u1").sessionId;
    expect(sessionId).toBeTruthy();
    expect(anyBridge.surfaceSourceFor(sessionId)).toBe("dingtalk");
    const sent = mock.received[0] as { id?: string };
    expect(sent.id).toBeTruthy();
    const ids = (bridge as unknown as { dingTalkMessageIds: Map<string, number> }).dingTalkMessageIds;
    expect(ids.has(sent.id!)).toBe(true);
  });

  it("a DingTalk user/message echo re-affirms 'dingtalk' (does not leave a flipped marker)", async () => {
    const anyBridge = bridge as unknown as {
      handleMessage(m: unknown): Promise<void>;
      handleSessionEvent(s: string, e: unknown): void;
      state: { getUser(u: string): { sessionId: string } };
      surfaceSourceFor(s: string): string | undefined;
    };
    await anyBridge.handleMessage(dingtalkTextMessage("钉钉消息"));
    const sessionId = anyBridge.state.getUser("u1").sessionId;
    const sent = mock.received[0] as { id?: string };
    anyBridge.handleSessionEvent(sessionId, {
      type: "agent/inbox/spliced",
      seq: 1,
      time: Date.now(),
      data: {
        target: "next-turn",
        start: 0,
        removedCount: 0,
        inserted: [{ id: sent.id, role: "user" }],
      },
    });
    expect(anyBridge.surfaceSourceFor(sessionId)).toBe("dingtalk");
    anyBridge.handleSessionEvent(sessionId, {
      type: "user/message",
      seq: 2,
      time: Date.now(),
      data: {
        id: sent.id,
        role: "user",
        content: [{ type: "text", text: "钉钉消息" }],
        source: { kind: "user" },
      },
    });
    expect(anyBridge.surfaceSourceFor(sessionId)).toBe("dingtalk");
  });
});

describe("/surface command", () => {
  it("toggles the in-memory switch and reports status", async () => {
    const mockAgent = makeMockAgent("wx-s1");
    const cmdBridge = makeBridge(mockAgent);
    const anyBridge = cmdBridge as unknown as {
      handleMessage(m: unknown): Promise<void>;
      getConfig(): { surfacePromptEnabled: boolean };
    };

    await anyBridge.handleMessage(dingtalkTextMessage("/surface"));
    expect(sendTextMessage.mock.calls.at(-1)?.[0]).toContain("钉钉渠道提示词: off");

    await anyBridge.handleMessage(dingtalkTextMessage("/wxprompt on"));
    expect(anyBridge.getConfig().surfacePromptEnabled).toBe(true);
    expect(sendTextMessage.mock.calls.at(-1)?.[0]).toContain("已开启");

    await anyBridge.handleMessage(dingtalkTextMessage("/surface off"));
    expect(anyBridge.getConfig().surfacePromptEnabled).toBe(false);
    expect(sendTextMessage.mock.calls.at(-1)?.[0]).toContain("已关闭");
  });
});
