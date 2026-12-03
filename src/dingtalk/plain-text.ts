/**
 * Markdown → readable plain text, for the one DingTalk route that does not
 * render it.
 *
 * The session webhook accepts a `{msgtype:"markdown"}` payload but the client
 * does NOT render it: the recipient sees the raw source — `## 标题`,
 * `| a | b |`, `**加粗**`, `[文字](链接)`. The robot API's `sampleMarkdown`
 * renders the very same body correctly, so the bridge sends through the robot
 * API first and keeps the webhook only for contacts that have no staff id (they
 * cannot be addressed by `batchSend` at all).
 *
 * On that fallback the body must arrive as plain text — a reader must never be
 * shown syntax noise. The conversion is intentionally conservative: it strips
 * markers, keeps every word, and never touches text inside a fenced block
 * (code is the one place markers are content, not formatting).
 */

/** A fenced-code delimiter line (``` and ```lang). */
const FENCE = /^\s{0,3}```/;

/** A table row made only of pipes, dashes, colons and spaces. */
const TABLE_RULE = /^[\s|:-]+$/;

function isTableRule(line: string): boolean {
  return line.includes("|") && line.includes("-") && TABLE_RULE.test(line);
}

/** One Markdown line → plain text. Never throws, never re-scans its output. */
function plainLine(line: string): string {
  if (isTableRule(line)) return "";
  let value = line;
  if (/^\s*\|/.test(value)) {
    const cells = value.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
    value = cells.join(" ｜ ");
  }
  return value
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/^#{1,6}\s+/, "")
    .replace(/^>\s?/, "")
    .replace(/!\[([^\]]*)\]\(([^)]*)\)/g, (_match: string, alt: string, url: string) => (alt.trim() ? `${alt}（${url}）` : url))
    .replace(/\[([^\]]+)\]\(([^)]*)\)/g, (_match: string, label: string, url: string) => `${label}（${url}）`)
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/(^|[\s（(])\*([^*\n]+)\*/g, "$1$2");
}

/** Convert one outbound Markdown body into plain text for the webhook route. */
export function markdownToPlainText(text: string): string {
  if (!text) return "";
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let inCode = false;
  for (const line of lines) {
    if (FENCE.test(line)) {
      inCode = !inCode;
      continue;
    }
    out.push(inCode ? line : plainLine(line));
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
