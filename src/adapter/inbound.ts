/**
 * Inbound adapter: DingTalk attachments → DSH content blocks.
 *
 * The DingTalk callback carries no bytes, so an attachment is downloaded here,
 * written next to the session's private temp directory, and handed to the model
 * as a POINTER (never inlined) — the same contract the previous channel used:
 * a file is something the model `read`s, not something the bridge pastes into
 * the prompt.
 *
 * Derived from wechat-opencode (MIT) — https://github.com/pan17/wechat-opencode.
 */

import path from "node:path";
import crypto from "node:crypto";
import type { DingTalkApi } from "../dingtalk/api.js";
import { downloadAttachment } from "../dingtalk/media.js";
import type { DingTalkCredentials, InboundAttachment, InboundMessage } from "../dingtalk/types.js";
import { ensurePrivateDir, writePrivateFile } from "../utils/secure-fs.js";
import { formatFileMention } from "../bridge/at-refs.js";

export interface PromptBlock {
  type: "text";
  text: string;
}

/**
 * How a saved inbound attachment is announced to the model.
 *
 *   - `"at"` — a host `@文件` reference (`@path` / `@"path with spaces"`), the
 *     exact token the GUI composer produces, so the GUI renders an openable
 *     chip. `dsh-file-reference-local` installs `FILE_REFERENCE_PROMPT` for it,
 *     which tells the model to call `read`.
 *   - `"path"` (default) — the plain-path wording (`文件已保存到: <abs path>`),
 *     which reads correctly whatever the host has mounted. Same pointer,
 *     different spelling.
 *
 * NEITHER mode pastes the file's content: a file is a POINTER.
 */
export type MediaRefStyle = "path" | "at";

/** Everything the adapter needs to redeem one `downloadCode`. */
export interface AttachmentContext {
  api: DingTalkApi;
  credentials: DingTalkCredentials;
  log: (msg: string) => void;
  /** Private directory the attachment is written to. */
  tempDir: string;
  refStyle?: MediaRefStyle;
  /** Ceiling for one download (bytes). */
  maxBytes?: number;
  signal?: AbortSignal;
}

/**
 * Save downloaded bytes to the private temp directory with a unique name.
 *
 * Inbound media is the user's own content, so it lives under the same private
 * policy as the rest of the storage dir: directory 0o700, file 0o600 (Windows
 * ignores the mode and relies on the inherited ACLs — see secure-fs).
 */
function saveToTemp(buffer: Buffer, fileName: string, tempDir: string): string {
  ensurePrivateDir(tempDir);
  const safeName = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}-${fileName.replace(/[^\w.-]/g, "_")}`;
  const filePath = path.join(tempDir, safeName);
  writePrivateFile(filePath, buffer);
  return filePath;
}

/**
 * Render one saved path as the pointer the model should see.
 *
 * In `"at"` mode the path goes through {@link formatFileMention} — the SAME
 * spelling layer `/at f` uses, byte-compatible with
 * `@deepseek-ai/dsh-file-reference`'s grammar — with Windows separators folded
 * to `/`. A path that grammar cannot express falls back to the plain path
 * rather than producing a token that would silently truncate into prose.
 */
function mediaPointer(realPath: string, style: MediaRefStyle): string {
  if (style === "at") {
    const mention = formatFileMention({
      path: realPath.split(path.sep).join("/"),
      kind: "file",
    });
    if (mention) return mention;
  }
  return realPath;
}

/** The phrase the model reads for one saved attachment. */
function mediaNotice(realPath: string, style: MediaRefStyle): string {
  const pointer = mediaPointer(realPath, style);
  return style === "at" ? pointer : `文件已保存到: ${pointer}`;
}

/**
 * Detect an image file's real format from its magic bytes: DingTalk gives the
 * picture a name but not reliably an extension, and a mislabeled file would
 * leave the agent unable to open it. Returns the extension WITHOUT the dot.
 */
export function detectImageExtension(buffer: Buffer): string {
  if (!buffer || buffer.length < 12) return "jpg";
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return "png";
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "jpg";
  }
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) {
    return "gif";
  }
  if (
    buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
    buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50
  ) {
    return "webp";
  }
  return "jpg";
}

/** Whether an attachment may be HELD for the media/text merge window. */
export function isHoldableAttachment(attachment: InboundAttachment | undefined): attachment is InboundAttachment {
  if (!attachment) return false;
  // A voice note that DingTalk already transcribed arrives as TEXT and never
  // reaches here; a raw audio blob has no usable model payload, so holding it
  // would only delay a turn to merge in a placeholder.
  if (attachment.kind === "audio") return false;
  return attachment.downloadCode.length > 0;
}

/**
 * Convert one inbound DingTalk message to prompt content blocks.
 *
 * The DingTalk surface context is NOT injected here — it lives in a global
 * runtime context (index.ts `dsh-dingtalk-surface`) so the session-title
 * generator keeps seeing the user's own words.
 */
export async function dingTalkMessageToPrompt(
  msg: InboundMessage,
  ctx: AttachmentContext,
): Promise<PromptBlock[]> {
  const blocks: PromptBlock[] = [];
  const refStyle: MediaRefStyle = ctx.refStyle ?? "path";

  if (msg.text) blocks.push({ type: "text", text: msg.text });

  const attachment = msg.attachment;
  if (attachment) {
    try {
      ctx.log(`Downloading inbound ${attachment.kind} from DingTalk...`);
      const downloaded = await downloadAttachment(ctx.api, ctx.credentials, attachment, {
        robotCode: ctx.credentials.robotCode,
        ...(ctx.maxBytes !== undefined ? { maxBytes: ctx.maxBytes } : {}),
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
      const fileName = attachment.kind === "image"
        ? `image.${detectImageExtension(downloaded.bytes)}`
        : downloaded.fileName;
      const realPath = saveToTemp(downloaded.bytes, fileName, ctx.tempDir);
      if (attachment.kind === "image") {
        blocks.push({ type: "text", text: `[收到图片] ${mediaNotice(realPath, refStyle)}` });
      } else if (attachment.kind === "video") {
        blocks.push({ type: "text", text: `[收到视频] ${mediaNotice(realPath, refStyle)}` });
      } else if (attachment.kind === "audio") {
        blocks.push({ type: "text", text: `[收到语音消息（无转写）] ${mediaNotice(realPath, refStyle)}` });
      } else {
        blocks.push({
          type: "text",
          text: `[收到文件: ${attachment.fileName ?? downloaded.fileName}] ${mediaNotice(realPath, refStyle)}`,
        });
      }
    } catch (error) {
      ctx.log(`Attachment download failed, skipping: ${String(error)}`);
      blocks.push({ type: "text", text: `[收到${attachmentLabel(attachment.kind)} - 下载失败]` });
    }
  }

  if (blocks.length === 0) blocks.push({ type: "text", text: "[空消息]" });
  return blocks;
}

function attachmentLabel(kind: InboundAttachment["kind"]): string {
  if (kind === "image") return "图片";
  if (kind === "video") return "视频";
  if (kind === "audio") return "语音消息";
  return "文件";
}
