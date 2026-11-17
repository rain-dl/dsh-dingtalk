/**
 * Outbound text preparation for DingTalk.
 *
 * DingTalk renders GitHub-flavoured markdown in AI cards and in
 * `sampleMarkdown` robot messages, so the old WeChat markdown FILTER is gone:
 * its job was to DELETE syntax WeChat could not render. What remains is a
 * conservative normaliser — strip ANSI, normalise line endings, bound blank
 * runs — and markdown must survive it untouched.
 */

import { describe, expect, it } from "vitest";
import { formatForDingTalk } from "../src/adapter/outbound.js";

const FENCE = "\u0060\u0060\u0060";

describe("formatForDingTalk", () => {
  it("keeps markdown intact — DingTalk renders it", () => {
    const body = [
      "# Title",
      "",
      "**bold** and *italic*",
      "",
      "| a | b |",
      "| - | - |",
      "",
      FENCE + "js",
      "const x = 1;",
      FENCE,
    ].join("\n");
    expect(formatForDingTalk(body)).toBe(body);
  });

  it("keeps image references and links instead of stripping them", () => {
    expect(formatForDingTalk("![logo](https://x/y.png)")).toBe("![logo](https://x/y.png)");
    expect(formatForDingTalk("[docs](https://dsh.dev)")).toBe("[docs](https://dsh.dev)");
  });

  it("strips ANSI colour sequences", () => {
    expect(formatForDingTalk("\u001b[31mred\u001b[0m")).toBe("red");
    expect(formatForDingTalk("a\u001b[1;32mb\u001b[0mc")).toBe("abc");
  });

  it("normalises CRLF and CR to LF", () => {
    expect(formatForDingTalk("a\r\nb\rc")).toBe("a\nb\nc");
  });

  it("trims trailing spaces and tabs at line ends", () => {
    expect(formatForDingTalk("a   \nb\t\nc")).toBe("a\nb\nc");
  });

  it("bounds runs of blank lines so a card cannot become one long gap", () => {
    expect(formatForDingTalk("a\n\n\n\n\n\nb")).toBe("a\n\n\nb");
  });

  it("trims the body and returns an empty string for empty input", () => {
    expect(formatForDingTalk("  \n body \n ")).toBe("body");
    expect(formatForDingTalk("")).toBe("");
    expect(formatForDingTalk("   ")).toBe("");
  });
});
