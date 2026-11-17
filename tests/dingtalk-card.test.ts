/**
 * Throttled AI-card stream: latest-wins updates, finalise, failure fallback.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { CARD_CLOSED_TEXT, DingTalkCardStream } from "../src/dingtalk/card.js";

interface FakeApi {
  createAiCard: ReturnType<typeof vi.fn>;
  updateAiCard: ReturnType<typeof vi.fn>;
  finishAiCard: ReturnType<typeof vi.fn>;
  failAiCard: ReturnType<typeof vi.fn>;
}

function makeApi(overrides: Partial<FakeApi> = {}): FakeApi {
  return {
    createAiCard: vi.fn(async () => ({ cardInstanceId: "dsh_test" })),
    updateAiCard: vi.fn(async () => undefined),
    finishAiCard: vi.fn(async () => undefined),
    failAiCard: vi.fn(async () => undefined),
    ...overrides,
  } as FakeApi;
}

function makeStream(api: FakeApi, signal?: AbortSignal) {
  return new DingTalkCardStream({
    api: api as never,
    credentials: { clientId: "app", clientSecret: "secret" },
    robotCode: "robot",
    target: { type: "user", userId: "u-1" },
    logger: { warn: () => {}, error: () => {} },
    updateIntervalMs: 0,
    ...(signal ? { signal } : {}),
  });
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

afterEach(() => {
  vi.restoreAllMocks();
});

describe("DingTalkCardStream", () => {
  it("creates the card, streams the latest body and finalises it", async () => {
    const api = makeApi();
    const stream = makeStream(api);
    expect(await stream.start("thinking")).toBe(true);
    expect(stream.active).toBe(true);
    expect(api.createAiCard).toHaveBeenCalledWith(expect.objectContaining({ text: "thinking" }));

    stream.push("step 1");
    stream.push("step 2");
    await tick();
    const updates = api.updateAiCard.mock.calls.map((call) => (call[0] as { text: string }).text);
    expect(updates.at(-1)).toBe("step 2");

    expect(await stream.finish("done")).toBe(true);
    expect(api.finishAiCard).toHaveBeenCalledWith(expect.objectContaining({ text: "done" }));
    expect(stream.active).toBe(false);
  });

  it("ignores push after finish", async () => {
    const api = makeApi();
    const stream = makeStream(api);
    await stream.start("a");
    await stream.finish("done");
    const before = api.updateAiCard.mock.calls.length;
    stream.push("late");
    await tick();
    expect(api.updateAiCard.mock.calls.length).toBe(before);
  });

  it("returns false when the card cannot be created", async () => {
    const api = makeApi({ createAiCard: vi.fn(async () => { throw new Error("boom"); }) });
    const stream = makeStream(api);
    expect(await stream.start("thinking")).toBe(false);
    expect(stream.active).toBe(false);
  });

  it("closes the card with an explicit failure state", async () => {
    const api = makeApi();
    const stream = makeStream(api);
    await stream.start("a");
    expect(await stream.fail("interrupted")).toBe(true);
    expect(api.failAiCard).toHaveBeenCalledWith(expect.objectContaining({ text: "interrupted" }));
  });

  it("closes the card when its signal aborts", async () => {
    const api = makeApi();
    const controller = new AbortController();
    const stream = makeStream(api, controller.signal);
    await stream.start("a");
    controller.abort();
    await tick();
    expect(api.failAiCard).toHaveBeenCalledWith(expect.objectContaining({ text: CARD_CLOSED_TEXT }));
    expect(stream.active).toBe(false);
  });

  it("does not start twice", async () => {
    const api = makeApi();
    const stream = makeStream(api);
    expect(await stream.start("a")).toBe(true);
    expect(await stream.start("b")).toBe(false);
    expect(api.createAiCard).toHaveBeenCalledTimes(1);
  });
});
