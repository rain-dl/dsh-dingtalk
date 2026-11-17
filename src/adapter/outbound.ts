/**
 * Outbound text preparation for DingTalk.
 *
 * DingTalk renders GitHub-flavoured markdown in AI cards and in
 * `sampleMarkdown` robot messages, so the previous channel's markdown FILTER
 * (which stripped syntax DingTalk could not render) is counter-productive here:
 * it would delete formatting DingTalk shows natively, including the code
 * fences and tables an agent answer usually relies on.
 *
 * What remains is a conservative normaliser: strip ANSI colour sequences (a
 * TUI tool's output is noise inside a chat bubble), normalise line endings,
 * and bound runs of blank lines so a card does not become one long gap.
 */

/** ESC[…m and friends (CSI sequences) — never useful in a chat message. */
const ANSI_ESCAPE = /\u001b\[[0-9;?]*[A-Za-z]/g;

/** Prepare one outbound message body for DingTalk delivery. */
export function formatForDingTalk(text: string): string {
  if (!text) return "";
  return text
    .replace(ANSI_ESCAPE, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{4,}/g, "\n\n\n")
    .trim();
}