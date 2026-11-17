/**
 * DingTalk OpenAPI client: token cache, reply routes, uploads, AI cards.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDingTalkApi,
  DingTalkApiError,
  isAuthError,
  isRejectedError,
  isTransientError,
  normalizeSessionWebhook,
} from "../src/dingtalk/api.js";

interface Call { url: string; body: string; headers: Record<string, string> }

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function makeApi(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({
      url,
      body: typeof init.body === "string" ? init.body : "",
      headers: (init.headers ?? {}) as Record<string, string>,
    });
    return handler(url, init);
  }) as typeof fetch;
  return { api: createDingTalkApi({ fetchImpl }), calls };
}

const creds = { clientId: "app-key", clientSecret: "app-secret" };

afterEach(() => {
  vi.restoreAllMocks();
});

describe("access token", () => {
  it("caches per app key and shares an in-flight request", async () => {
    let tokenCalls = 0;
    const { api } = makeApi((url) => {
      expect(url).toContain("/v1.0/oauth2/accessToken");
      tokenCalls++;
      return jsonResponse({ accessToken: "tok-1", expireIn: 7200 });
    });
    expect(await api.accessToken(creds)).toBe("tok-1");
    expect(await api.accessToken(creds)).toBe("tok-1");
    expect(tokenCalls).toBe(1);
  });

  it("surfaces a credential rejection as a typed auth error", async () => {
    const { api } = makeApi(() => jsonResponse({ code: "invalid_app_key_or_app_secret" }, 401));
    const error = await api.accessToken(creds).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(DingTalkApiError);
    expect(isAuthError(error)).toBe(true);
    expect(isTransientError(error)).toBe(false);
  });

  it("rejects a missing credential pair", async () => {
    const { api } = makeApi(() => jsonResponse({}));
    await expect(api.accessToken({ clientId: "", clientSecret: "" })).rejects.toBeInstanceOf(DingTalkApiError);
  });
});

describe("reply routes", () => {
  it("posts a plain-text reply through the session webhook", async () => {
    const { api, calls } = makeApi((url) =>
      url.includes("/oauth2/accessToken") ? jsonResponse({ accessToken: "tok", expireIn: 7200 }) : jsonResponse({ errcode: 0 }),
    );
    await api.sendSessionText({
      credentials: creds,
      sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=abc",
      text: "hello",
    });
    const reply = calls.find((call) => call.url.includes("sendBySession"));
    expect(reply?.headers["x-acs-dingtalk-access-token"]).toBe("tok");
    expect(JSON.parse(reply?.body ?? "{}")).toEqual({ msgtype: "text", text: { content: "hello" } });
  });

  it("rejects a webhook that does not belong to dingtalk.com", () => {
    expect(() => normalizeSessionWebhook("https://evil.example.com/send")).toThrow(DingTalkApiError);
    expect(() => normalizeSessionWebhook("http://oapi.dingtalk.com/send")).toThrow(DingTalkApiError);
    expect(normalizeSessionWebhook("https://oapi.dingtalk.com/robot/sendBySession?session=abc")).toContain("oapi.dingtalk.com");
  });

  it("sends markdown proactively to one user", async () => {
    const { api, calls } = makeApi((url) =>
      url.includes("/oauth2/accessToken") ? jsonResponse({ accessToken: "tok", expireIn: 7200 }) : jsonResponse({ processQueryKey: "k" }),
    );
    await api.sendRobotText({
      credentials: creds,
      target: { type: "user", userId: "staff-1", robotCode: "robot-1" },
      text: "**done**",
      markdown: true,
    });
    const send = calls.find((call) => call.url.includes("oToMessages/batchSend"));
    const body = JSON.parse(send?.body ?? "{}");
    expect(body.robotCode).toBe("robot-1");
    expect(body.msgKey).toBe("sampleMarkdown");
    expect(JSON.parse(body.msgParam)).toMatchObject({ text: "**done**" });
    expect(body.userIds).toEqual(["staff-1"]);
  });

  it("classifies a rejected send", async () => {
    const { api } = makeApi((url) =>
      url.includes("/oauth2/accessToken") ? jsonResponse({ accessToken: "tok", expireIn: 7200 }) : jsonResponse({ code: "sendMessage.model.notMatch" }),
    );
    const error = await api
      .sendRobotText({ credentials: creds, target: { type: "user", userId: "u", robotCode: "r" }, text: "x" })
      .catch((err: unknown) => err);
    expect(isRejectedError(error)).toBe(true);
  });
});

describe("attachments", () => {
  it("uploads a file then sends sampleFile", async () => {
    const { api, calls } = makeApi((url) => {
      if (url.includes("/oauth2/accessToken")) return jsonResponse({ accessToken: "tok", expireIn: 7200 });
      if (url.includes("/media/upload")) return jsonResponse({ errcode: 0, media_id: "@media-1" });
      return jsonResponse({ processQueryKey: "k" });
    });
    await api.sendFile({
      credentials: creds,
      target: { type: "user", userId: "u", robotCode: "r" },
      fileName: "report.txt",
      bytes: Buffer.from("body"),
    });
    const upload = calls.find((call) => call.url.includes("/media/upload"));
    expect(upload?.url).toContain("type=file");
    expect(upload?.url).toContain("access_token=tok");
    const send = calls.find((call) => call.url.includes("oToMessages/batchSend"));
    const body = JSON.parse(send?.body ?? "{}");
    expect(body.msgKey).toBe("sampleFile");
    expect(JSON.parse(body.msgParam)).toMatchObject({ mediaId: "@media-1", fileName: "report.txt", fileType: "txt" });
  });

  it("rejects an upload without a media id", async () => {
    const { api } = makeApi((url) =>
      url.includes("/oauth2/accessToken") ? jsonResponse({ accessToken: "tok", expireIn: 7200 }) : jsonResponse({ errcode: 0 }),
    );
    await expect(
      api.sendFile({
        credentials: creds,
        target: { type: "user", userId: "u", robotCode: "r" },
        fileName: "a.bin",
        bytes: Buffer.from("x"),
      }),
    ).rejects.toBeInstanceOf(DingTalkApiError);
  });

  it("redeems a download code and downloads the bytes", async () => {
    const { api } = makeApi((url) => {
      if (url.includes("/oauth2/accessToken")) return jsonResponse({ accessToken: "tok", expireIn: 7200 });
      if (url.includes("/v1.0/robot/messageFiles/download")) {
        return jsonResponse({ downloadUrl: "https://files.dingtalk.com/abc" });
      }
      return new Response(Buffer.from("payload"), { status: 200, headers: { "content-type": "application/octet-stream" } });
    });
    const out = await api.downloadAttachment({
      credentials: creds,
      downloadCode: "dc-1",
      robotCode: "r",
    });
    expect(out.bytes.toString()).toBe("payload");
  });

  it("enforces the inbound size ceiling", async () => {
    const { api } = makeApi((url) => {
      if (url.includes("/oauth2/accessToken")) return jsonResponse({ accessToken: "tok", expireIn: 7200 });
      if (url.includes("/v1.0/robot/messageFiles/download")) {
        return jsonResponse({ downloadUrl: "https://files.dingtalk.com/abc" });
      }
      return new Response(Buffer.alloc(64), { status: 200 });
    });
    const error = await api
      .downloadAttachment({ credentials: creds, downloadCode: "dc", robotCode: "r", maxBytes: 8 })
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(DingTalkApiError);
  });
});

describe("AI cards", () => {
  it("creates, streams and finalises one card", async () => {
    const { api, calls } = makeApi((url) =>
      url.includes("/oauth2/accessToken") ? jsonResponse({ accessToken: "tok", expireIn: 7200 }) : jsonResponse({}),
    );
    const created = await api.createAiCard({
      credentials: creds,
      robotCode: "r",
      target: { type: "user", userId: "u" },
      text: "thinking",
    });
    expect(created.cardInstanceId).toMatch(/^dsh_/);
    await api.updateAiCard({
      credentials: creds,
      robotCode: "r",
      target: { type: "user", userId: "u" },
      cardInstanceId: created.cardInstanceId,
      text: "progress",
    });
    await api.finishAiCard({
      credentials: creds,
      robotCode: "r",
      target: { type: "user", userId: "u" },
      cardInstanceId: created.cardInstanceId,
      text: "done",
    });
    expect(calls.some((call) => call.url.includes("card/instances/createAndDeliver"))).toBe(true);
    const streaming = calls.filter((call) => call.url.includes("card/streaming"));
    expect(streaming.length).toBeGreaterThanOrEqual(2);
    const finalize = streaming.map((call) => JSON.parse(call.body)).find((body) => body.isFinalize === true);
    expect(finalize).toMatchObject({ key: "msgContent", isFull: true, isError: false });
    const status = calls.filter((call) => call.url.endsWith("/v1.0/card/instances"));
    expect(status.length).toBe(1);
    expect(JSON.parse(status[0]?.body ?? "{}").cardData.cardParamMap.flowStatus).toBe("3");
  });

  it("keeps a delivered card when the first streaming frame fails", async () => {
    let cardStreaming = 0;
    const { api, calls } = makeApi((url) => {
      if (url.includes("/oauth2/accessToken")) return jsonResponse({ accessToken: "tok", expireIn: 7200 });
      if (url.includes("card/streaming")) {
        cardStreaming++;
        return cardStreaming === 1 ? jsonResponse({ code: "internal" }, 500) : jsonResponse({});
      }
      return jsonResponse({});
    });
    // createAndDeliver already carries the text, so a failed first streaming
    // frame must NOT throw: the instance stays usable for finishAiCard.
    const created = await api.createAiCard({
      credentials: creds,
      robotCode: "r",
      target: { type: "user", userId: "u" },
      text: "thinking",
    });
    expect(created.cardInstanceId).toMatch(/^dsh_/);
    expect(cardStreaming).toBe(1);
  });

  it("closes the card when createAndDeliver itself fails", async () => {
    const { api, calls } = makeApi((url) => {
      if (url.includes("/oauth2/accessToken")) return jsonResponse({ accessToken: "tok", expireIn: 7200 });
      if (url.includes("card/instances/createAndDeliver")) return jsonResponse({ code: "internal" }, 500);
      return jsonResponse({});
    });
    await expect(
      api.createAiCard({ credentials: creds, robotCode: "r", target: { type: "user", userId: "u" }, text: "x" }),
    ).rejects.toBeInstanceOf(DingTalkApiError);
    // The cleanup closes the (possibly visible) instance so no spinner hangs.
    const cleanup = calls.filter((call) => call.url.endsWith("/v1.0/card/instances") || call.url.includes("card/streaming"));
    expect(cleanup.length).toBeGreaterThan(0);
  });

  it("refuses a card target without a user id", async () => {
    const { api } = makeApi(() => jsonResponse({}));
    await expect(
      api.createAiCard({ credentials: creds, robotCode: "r", target: { type: "user" }, text: "x" }),
    ).rejects.toBeInstanceOf(DingTalkApiError);
  });
});