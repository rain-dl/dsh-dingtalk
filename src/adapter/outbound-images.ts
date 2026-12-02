/**
 * Local image references inside one outbound Markdown body.
 *
 * Both DingTalk transports render Markdown: the streaming AI card
 * (`/v1.0/card/streaming`) and `sampleMarkdown` robot messages. A Markdown
 * image therefore reaches the client as an <img> pointing at whatever URL the
 * agent wrote — and an agent answer that shows a screenshot usually writes a
 * LOCAL path (`![](build/shots/ui_scale_200.png)`, because that is exactly what
 * the desktop GUI renders inline).
 *
 * The DingTalk client cannot read this machine's filesystem, so it paints its
 * grey "broken image" placeholder and the picture never appears.
 *
 * The bridge therefore lifts local image references out of the text and sends
 * the files as real image messages (`oapi media/upload` -> `sampleImageMsg`),
 * which is the only representation DingTalk renders inline. Remote URLs are
 * left in the Markdown untouched: the client loads those by itself.
 */

/** Extensions DingTalk renders as an inline image message. */
export const OUTBOUND_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
]);

/** What one Markdown image target turns into. */
export type LocalImageResolution =
  /** A local file that can be attached as an image message. */
  | { kind: "image"; path: string }
  /** A local image reference that cannot be attached; `reason` replaces it. */
  | { kind: "unavailable"; reason: string }
  /** Not ours to handle (remote URL, non-image file): keep the Markdown. */
  | { kind: "other" };

/** One file lifted out of the text. */
export interface OutboundImage {
  /** Absolute path to read the bytes from. */
  path: string;
  /** File name DingTalk shows for the attachment. */
  name: string;
}

export interface SplitOutboundImages {
  /** The body with every lifted reference removed. */
  text: string;
  /** Files to deliver as image messages, in the order they appeared. */
  images: OutboundImage[];
}

/** `![alt](target)` and `![alt](<target>)`, with an optional `"title"`. */
const IMAGE_REFERENCE = /!\[([^\]\n]*)\]\(\s*(?:<([^>\n]+)>|([^)\s]+))(?:\s+"[^"\n]*")?\s*\)/g;

/** `http:`, `https:`, `data:`, `blob:`, protocol-relative — all remote. */
const REMOTE_TARGET = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

/**
 * A Windows drive path (`C:\\shots\\a.png` written with single separators,
 * `D:/shots/a.png`) is local even
 * though it starts with `letter:` and would otherwise parse as a URL scheme.
 */
const WINDOWS_DRIVE = /^[a-z]:[\\/]/i;

/** Whether a Markdown image target must be read from this machine. */
export function isLocalImageTarget(target: string): boolean {
  const value = target.trim();
  if (!value) return false;
  if (WINDOWS_DRIVE.test(value)) return true;
  return !REMOTE_TARGET.test(value);
}

function baseName(value: string): string {
  const parts = value.split(/[\\/]+/);
  return parts[parts.length - 1] || value;
}

/** Collapse the blank lines a removed reference leaves behind. */
function tidy(text: string): string {
  return text
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Split one outbound body into the text DingTalk should render and the local
 * images that must go out as separate image messages.
 *
 * `resolve` owns every filesystem decision (existence, size, extension), so
 * this stays pure and unit-testable.
 */
export function splitLocalImages(
  text: string,
  resolve: (target: string) => LocalImageResolution,
): SplitOutboundImages {
  if (!text) return { text: "", images: [] };
  const images: OutboundImage[] = [];
  const kept = text.replace(
    IMAGE_REFERENCE,
    (reference: string, alt: string, angled: string | undefined, bare: string | undefined): string => {
      const target = (angled ?? bare ?? "").trim();
      if (!target || !isLocalImageTarget(target)) return reference;
      const resolution = resolve(target);
      if (resolution.kind === "image") {
        images.push({ path: resolution.path, name: baseName(resolution.path) });
        return "";
      }
      if (resolution.kind === "unavailable") {
        const label = alt.trim() || target;
        return `（${resolution.reason}：${label}）`;
      }
      return reference;
    },
  );
  return { text: images.length > 0 ? tidy(kept) : kept, images };
}
