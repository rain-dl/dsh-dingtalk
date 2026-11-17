/**
 * Outbound facade: webhook first, robot API when the webhook is unusable.
 */

import { describe, expect, it, vi } from "vitest";
import { DingTalkApiError } from "../src/dingtalk/api.js";
import { sendMediaMessage, sendTextMessage, splitText } from "../src/dingtalk/send.js";

function makeApi(overrides: Record<string, unknown> = {}) {
  return {
    sendSessionText: vi.fn(async () => undefined),
    sendRobotText: vi.fn(async () => undefined),
    sendFile: vi.fn(async () => undefined),
    sendImage: vi.fn(async () => undefined),
    ...overrides,
  };
}

const credentials = { clientId: "app", clientSecret: "secret", robotCode: "robot", cardTemplateId: "tpl" };

function context(api: unknown, target: unknown) {
  return { api: api as never, credentials, robotCode: "robot", target: target as never };
}

describe("sendTextMessage", () => {
  it("uses the session webhook while it is still valid", async () => {
    const api = makeApi();
    const target = {
      conversationType: "single",
      conversationId: "c1",
      userId: "u1",
      messageId: "m1",
      sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=x",
      sessionWebhookExpiresAt: Date.now() + 60_000,
    };
    await sendTextMessage("hello", context(api, target));
    expect(api.sendSessionText).toHaveBeenCalledTimes(1);
    expect(api.sendRobotText).not.toHaveBeenCalled();
  });

  it("falls back to the robot API when the webhook has expired", async () => {
    const api = makeApi();
    const target = {
      conversationType: "single",
      conversationId: "c1",
      userId: "u1",
      messageId: "m1",
      sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=x",
      sessionWebhookExpiresAt: Date.now() - 1,
    };
    await sendTextMessage("hello", context(api, target));
    expect(api.sendSessionText).not.toHaveBeenCalled();
    expect(api.sendRobotText).toHaveBeenCalledWith(
      expect.objectContaining({ target: { type: "user", userId: "u1", robotCode: "robot" } }),
    );
  });

  it("retries over the robot API when the webhook is rejected mid-flight", async () => {
    const api = makeApi({
      sendSessionText: vi.fn(async () => {
        const error = new Error("expired");
        (error as unknown as { code: string }).code = "send-rejected";
        throw error;
      }),
    });
    const target = {
      conversationType: "single",
      conversationId: "c1",
      userId: "u1",
      messageId: "m1",
      sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=x",
    };
    await sendTextMessage("hello", context(api, target));
    expect(api.sendRobotText).toHaveBeenCalledTimes(1);
  });

  it("does not retry an auth failure over a second API", async () => {
    const api = makeApi({
      sendSessionText: vi.fn(async () => {
        throw new DingTalkApiError("http-error", "forbidden", { status: 401 });
      }),
    });
    const target = {
      conversationType: "single",
      conversationId: "c1",
      userId: "u1",
      sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=x",
    };
    await expect(sendTextMessage("hello", context(api, target))).rejects.toBeInstanceOf(DingTalkApiError);
    expect(api.sendRobotText).not.toHaveBeenCalled();
  });

  it("requires a proactive target when no webhook exists", async () => {
    await expect(sendTextMessage("hello", context(makeApi(), undefined))).rejects.toThrow(/回复目标缺失/);
  });

  it("drops an empty body without calling either route", async () => {
    const api = makeApi();
    await sendTextMessage("   ", context(api, { conversationType: "single", conversationId: "c", userId: "u" }));
    expect(api.sendSessionText).not.toHaveBeenCalled();
    expect(api.sendRobotText).not.toHaveBeenCalled();
  });
});

describe("sendMediaMessage", () => {
  it("sends images inline and everything else as a file card", async () => {
    const api = makeApi();
    const ctx = context(api, { conversationType: "single", conversationId: "c", userId: "u" });
    await sendMediaMessage("image", Buffer.from("x"), "shot.png", ctx);
    expect(api.sendImage).toHaveBeenCalledTimes(1);
    await sendMediaMessage("video", Buffer.from("x"), "clip.mp4", ctx);
    expect(api.sendFile).toHaveBeenCalledTimes(1);
  });

  it("refuses an attachment without a user id", async () => {
    const api = makeApi();
    await expect(
      sendMediaMessage("file", Buffer.from("x"), "a.txt", context(api, { conversationType: "single", conversationId: "c" })),
    ).rejects.toThrow(/用户 id/);
  });
});

describe("splitText", () => {
  it("delegates to the DingTalk splitter", () => {
    expect(splitText("hello", 10)).toEqual(["hello"]);
    expect(splitText("a".repeat(30), 10)).toHaveLength(3);
  });
});