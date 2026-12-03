/**
 * Outbound facade: robot API first (it renders Markdown), webhook as the
 * plain-text fallback for contacts with no staff id.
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

const liveWebhook = {
  conversationType: "single",
  conversationId: "c1",
  userId: "u1",
  messageId: "m1",
  sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=x",
  sessionWebhookExpiresAt: Date.now() + 60_000,
};

describe("sendTextMessage", () => {
  it("uses the robot API so Markdown is actually rendered", async () => {
    const api = makeApi();
    await sendTextMessage("## 标题\n\n**加粗**", context(api, liveWebhook));
    expect(api.sendRobotText).toHaveBeenCalledTimes(1);
    expect(api.sendSessionText).not.toHaveBeenCalled();
  });

  it("falls back to the webhook as PLAIN TEXT when the contact has no staff id", async () => {
    const api = makeApi();
    const target = {
      conversationType: "single",
      conversationId: "c1",
      messageId: "m1",
      sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=x",
      sessionWebhookExpiresAt: Date.now() + 60_000,
    };
    await sendTextMessage("## 标题\n\n**加粗**", context(api, target));
    expect(api.sendRobotText).not.toHaveBeenCalled();
    expect(api.sendSessionText).toHaveBeenCalledWith(
      expect.objectContaining({ text: "标题\n\n加粗" }),
    );
  });

  it("falls back to the webhook when the robot API refuses the payload", async () => {
    const api = makeApi({
      sendRobotText: vi.fn(async () => {
        throw new Error("refused");
      }),
    });
    await sendTextMessage("hello", context(api, liveWebhook));
    expect(api.sendSessionText).toHaveBeenCalledTimes(1);
  });

  it("does not retry an auth failure over a second API", async () => {
    const api = makeApi({
      sendRobotText: vi.fn(async () => {
        throw new DingTalkApiError("http-error", "forbidden", { status: 401 });
      }),
    });
    await expect(sendTextMessage("hello", context(api, liveWebhook))).rejects.toBeInstanceOf(DingTalkApiError);
    expect(api.sendSessionText).not.toHaveBeenCalled();
  });

  it("requires a target when neither route can reach the conversation", async () => {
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
