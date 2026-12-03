/**
 * Outbound facade: one place that decides HOW a message reaches the user.
 *
 * Two transports exist, and WHICH one goes first is decided by rendering, not
 * by convenience:
 *
 * - **robot API** (`oToMessages/batchSend`, `sampleMarkdown`) — renders the
 *   Markdown every answer, notice and command reply is written in. It is the
 *   primary route.
 * - **session webhook** — a per-inbound-message reply URL valid for ~1.5h that
 *   needs no `userId`, so it is the only route that reaches an external contact
 *   with no staff id. It accepts a Markdown payload but the CLIENT DOES NOT
 *   RENDER IT: the recipient sees the raw source (`## 标题`, `| a | b |`,
 *   `**加粗**`, `[文字](链接)`). It is therefore a fallback, and the body is
 *   reduced to plain text before it is sent over that route.
 *
 * Falling back from one to the other is built in, so a loop that keeps a
 * session alive for hours never loses a message to an expired webhook.
 */

import { isAuthError, isRateLimitError, isTransientError, type DingTalkApi } from "./api.js";
import { markdownToPlainText } from "./plain-text.js";
import {
  splitDingTalkText,
  type DingTalkCredentials,
  type OutboundTarget,
  type ReplyTarget,
} from "./types.js";

/** Everything a send needs: the API client, the credentials, and the route. */
export interface SendContext {
  api: DingTalkApi;
  credentials: DingTalkCredentials;
  robotCode: string;
  /** Reply webhook captured from the latest inbound message. */
  target?: ReplyTarget;
  /** Extension point / test seam. */
  signal?: AbortSignal;
  /** Render markdown (robot API) instead of plain text. */
  markdown?: boolean;
}

const WEBHOOK_EXPIRY_SLACK_MS = 10_000;

function webhookUsable(target: ReplyTarget | undefined, now = Date.now()): target is ReplyTarget & { sessionWebhook: string } {
  if (!target?.sessionWebhook) return false;
  if (typeof target.sessionWebhookExpiresAt !== "number") return true;
  return target.sessionWebhookExpiresAt - WEBHOOK_EXPIRY_SLACK_MS > now;
}

function proactiveTarget(ctx: SendContext): OutboundTarget | undefined {
  const target = ctx.target;
  if (!target) return undefined;
  if (target.conversationType === "group") {
    const openConversationId = target.openConversationId ?? target.conversationId;
    return openConversationId ? { type: "group", openConversationId, robotCode: ctx.robotCode } : undefined;
  }
  return target.userId ? { type: "user", userId: target.userId, robotCode: ctx.robotCode } : undefined;
}

/** Split a formatted reply into DingTalk-sized text chunks. */
export function splitText(text: string, limit: number): string[] {
  return splitDingTalkText(text, limit);
}

/**
 * Send one text message. Throws only when BOTH routes are unavailable or
 * refused.
 *
 * Order is deliberate: the robot API renders Markdown, the webhook does not.
 * Sending a Markdown answer over the webhook first would show the user raw
 * syntax whenever a reply is timely enough to have a live webhook — i.e. in the
 * common case — so the robot route leads and the webhook is the fallback for
 * contacts that cannot be addressed proactively.
 */
export async function sendTextMessage(text: string, ctx: SendContext): Promise<void> {
  const body = typeof text === "string" ? text.trim() : "";
  if (!body) return;
  const target = ctx.target;
  const proactive = proactiveTarget(ctx);

  if (proactive) {
    try {
      await ctx.api.sendRobotText({
        credentials: ctx.credentials,
        target: proactive,
        text: body,
        ...(ctx.markdown ? { markdown: true } : {}),
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
      return;
    } catch (error) {
      // Auth errors and rate limits are NOT route-specific: the second API would
      // fail the same way and spend another request doing it.
      if (isAuthError(error) || isRateLimitError(error) || isTransientError(error)) throw error;
      // The robot refused this payload (blocked bot, deleted conversation): the
      // webhook can still reach the same conversation.
      if (!webhookUsable(target)) throw error;
    }
  }

  if (!webhookUsable(target)) {
    throw new Error("钉钉回复目标缺失（既没有可用的用户 id，webhook 也已过期）");
  }
  await ctx.api.sendSessionText({
    credentials: ctx.credentials,
    sessionWebhook: target.sessionWebhook,
    // Plain text on purpose — this route does not render Markdown.
    text: markdownToPlainText(body),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  });
}

/** Send one attachment: images render inline, everything else is a file card. */
export async function sendMediaMessage(
  kind: "image" | "file" | "video" | "audio",
  bytes: Buffer,
  fileName: string,
  ctx: SendContext,
): Promise<void> {
  const proactive = proactiveTarget(ctx);
  if (!proactive) {
    throw new Error("钉钉发送附件需要用户 id（会话 webhook 不支持附件）");
  }
  if (kind === "image") {
    await ctx.api.sendImage({
      credentials: ctx.credentials,
      target: proactive,
      fileName,
      bytes,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
    return;
  }
  // Video/audio have no first-class robot message: DingTalk only offers a
  // generic file card, which still plays from the client's preview.
  await ctx.api.sendFile({
    credentials: ctx.credentials,
    target: proactive,
    fileName,
    bytes,
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  });
}

export { isAuthError, isRateLimitError, isRejectedError, isTransientError, DingTalkApiError } from "./api.js";