/**
 * Shared DingTalk test doubles.
 *
 * The bridge builds its own `DingTalkApi` in the constructor, so any test that
 * binds credentials would otherwise hit the network for the turn reaction and
 * the AI card. Each test file stubs the factory with `fakeDingTalkApi`:
 *
 *   vi.mock("../src/dingtalk/api.js", async (importOriginal) => {
 *     const actual = await importOriginal<typeof import("../src/dingtalk/api.js")>();
 *     const { fakeDingTalkApi } = await import("./helpers/dingtalk.js");
 *     return { ...actual, createDingTalkApi: () => fakeDingTalkApi };
 *   });
 *
 * The fixtures below build the canonical `InboundMessage` the bridge's inbound
 * path consumes, with a unique `msgId` per call (the de-dupe key).
 */

import { vi } from "vitest";
import type { InboundAttachment, InboundMessage } from "../../src/dingtalk/types.js";

/** A credential set that is complete but never used for a real request. */
export const TEST_CREDENTIALS = {
  clientId: "ding-client",
  clientSecret: "ding-secret",
  robotCode: "ding-robot",
  cardTemplateId: "tpl-test",
};

/** One shared stub api; every method resolves and is a spy. */
export const fakeDingTalkApi = new Proxy({} as Record<string, unknown>, {
  get(target, prop) {
    if (typeof prop === "symbol") return undefined;
    if (!(prop in target)) target[prop] = vi.fn(async () => undefined);
    return target[prop];
  },
});

let sequence = 0;

/** Reset the generated message ids (fresh ids per test where it matters). */
export function resetInboundSequence(): void {
  sequence = 0;
}

export interface InboundOptions {
  senderId?: string;
  /** Explicit msgId (de-dupe key); generated when omitted. */
  messageId?: string;
  createdAt?: number;
  conversationType?: "single" | "group";
  /** Body text delivered together with the attachment. */
  text?: string;
  attachmentKind?: InboundAttachment["kind"];
  fileName?: string;
  downloadCode?: string;
  transcript?: string;
}

/** Build one canonical inbound message. */
export function inboundMessage(opts: InboundOptions = {}): InboundMessage {
  sequence += 1;
  const id = opts.messageId ?? `msg-${sequence}`;
  const senderId = opts.senderId ?? "u1";
  const conversationType = opts.conversationType ?? "single";
  const now = Date.now();
  const attachment: InboundAttachment | undefined = opts.attachmentKind
    ? {
      kind: opts.attachmentKind,
      downloadCode: opts.downloadCode ?? "download-code",
      ...(opts.fileName ? { fileName: opts.fileName } : {}),
      ...(opts.transcript ? { transcript: opts.transcript } : {}),
    }
    : undefined;
  return {
    id,
    senderId,
    createdAt: opts.createdAt ?? now,
    ...(opts.text ? { text: opts.text } : {}),
    ...(attachment ? { attachment } : {}),
    target: {
      conversationType,
      conversationId: conversationType === "group" ? "cid-group" : "cid-single",
      messageId: id,
      userId: senderId,
      ...(conversationType === "group" ? { openConversationId: "cid-group" } : {}),
      sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=test",
      sessionWebhookExpiresAt: now + 3_600_000,
    },
  };
}

/** One inbound text message. */
export function inboundText(text: string, opts: InboundOptions = {}): InboundMessage {
  return inboundMessage({ ...opts, text });
}

/** One inbound attachment (optionally with a caption). */
export function inboundAttachment(
  kind: InboundAttachment["kind"],
  opts: InboundOptions = {},
): InboundMessage {
  return inboundMessage({ ...opts, attachmentKind: kind });
}
