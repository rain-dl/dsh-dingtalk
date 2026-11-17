/**
 * DingTalk channel primitives: callback normalisation, text chunking and the
 * card markdown renderer.
 */

import { describe, expect, it } from "vitest";
import {
  normalizeCardMarkdown,
  normalizeRobotCallback,
  splitDingTalkText,
} from "../src/dingtalk/types.js";

describe("normalizeRobotCallback", () => {
  it("maps a single-chat text message and keeps the reply route", () => {
    const msg = normalizeRobotCallback({
      msgId: "m1",
      senderStaffId: "staff-1",
      senderNick: "张三",
      createAt: 1_700_000_000_000,
      conversationType: "1",
      conversationId: "cid-1",
      sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=abc",
      sessionWebhookExpiredTime: 1_700_000_900_000,
      msgtype: "text",
      text: { content: "  你好  " },
    });
    expect(msg).toMatchObject({
      id: "m1",
      senderId: "staff-1",
      senderNick: "张三",
      text: "你好",
      createdAt: 1_700_000_000_000,
    });
    expect(msg?.target).toMatchObject({
      conversationType: "single",
      conversationId: "cid-1",
      userId: "staff-1",
      messageId: "m1",
    });
    expect(msg?.target.sessionWebhook).toContain("sendBySession");
    expect(msg?.target.sessionWebhookExpiresAt).toBe(1_700_000_900_000);
  });

  it("strips the bot mention from a group message", () => {
    const msg = normalizeRobotCallback({
      msgId: "m2",
      senderStaffId: "staff-1",
      conversationType: "2",
      conversationId: "group-1",
      msgtype: "text",
      text: { content: "@DSH助手  帮我看看这个" },
    });
    expect(msg?.text).toBe("帮我看看这个");
    expect(msg?.target.conversationType).toBe("group");
    expect(msg?.target.openConversationId).toBe("group-1");
  });

  it("turns media callbacks into one attachment", () => {
    const image = normalizeRobotCallback({
      msgId: "m3",
      senderStaffId: "s",
      msgtype: "picture",
      content: { downloadCode: "dc-img", pictureDownloadCode: "pdc" },
    });
    expect(image?.attachment).toEqual({ kind: "image", downloadCode: "dc-img" });
    expect(image?.text).toBeUndefined();

    const file = normalizeRobotCallback({
      msgId: "m4",
      senderStaffId: "s",
      msgtype: "file",
      content: { downloadCode: "dc-file", fileName: "报告.pdf", fileSize: 42 },
    });
    expect(file?.attachment).toEqual({
      kind: "file",
      downloadCode: "dc-file",
      fileName: "报告.pdf",
      sizeBytes: 42,
    });
  });

  it("prefers the server-side voice transcript over an audio download", () => {
    const msg = normalizeRobotCallback({
      msgId: "m5",
      senderStaffId: "s",
      msgtype: "audio",
      content: { recognition: "明天的会议改到三点", downloadCode: "dc-audio" },
    });
    expect(msg?.text).toBe("明天的会议改到三点");
    expect(msg?.attachment).toBeUndefined();
  });

  it("falls back to senderId when a staff id is absent", () => {
    const msg = normalizeRobotCallback({
      msgId: "m6",
      senderId: "$:LWCP_v1:$abc",
      msgtype: "text",
      text: { content: "hi" },
    });
    expect(msg?.senderId).toBe("$:LWCP_v1:$abc");
    expect(msg?.target.userId).toBeUndefined();
  });

  it("rejects a callback without an id or sender", () => {
    expect(normalizeRobotCallback({ msgtype: "text", text: { content: "hi" } })).toBeUndefined();
    expect(normalizeRobotCallback({ msgId: "x", msgtype: "text" })).toBeUndefined();
    expect(normalizeRobotCallback(undefined)).toBeUndefined();
  });

  it("ignores an unsupported msgtype instead of inventing a body", () => {
    const msg = normalizeRobotCallback({ msgId: "m7", senderStaffId: "s", msgtype: "markdown", text: { content: "x" } });
    expect(msg?.text).toBeUndefined();
    expect(msg?.attachment).toBeUndefined();
  });
});

describe("splitDingTalkText", () => {
  it("returns one chunk when the body fits", () => {
    expect(splitDingTalkText("hello", 10)).toEqual(["hello"]);
  });

  it("splits long bodies on a newline when one is close enough", () => {
    const body = `${"a".repeat(30)}\n${"b".repeat(30)}`;
    const chunks = splitDingTalkText(body, 40);
    expect(chunks).toHaveLength(2);
    expect(chunks.every((chunk) => chunk.length <= 40)).toBe(true);
    expect(chunks[0]).toBe("a".repeat(30));
  });

  it("drops an empty body", () => {
    expect(splitDingTalkText("   ", 10)).toEqual([]);
  });
});

describe("normalizeCardMarkdown", () => {
  it("turns bare line breaks into <br>", () => {
    expect(normalizeCardMarkdown("a\nb")).toBe("a<br>b");
  });

  it("keeps list and heading structure intact", () => {
    expect(normalizeCardMarkdown("title\n- one\n- two")).toBe("title\n- one\n- two");
  });

  it("never rewrites lines inside a fenced code block", () => {
    const out = normalizeCardMarkdown("```\nconst a = 1;\nconst b = 2;\n```");
    expect(out).toContain("const a = 1;\nconst b = 2;");
    expect(out).not.toContain("const a = 1;<br>");
  });
});
