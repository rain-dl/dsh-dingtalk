import { describe, expect, it } from "vitest";
import { markdownToPlainText } from "../src/dingtalk/plain-text.js";

describe("markdownToPlainText", () => {
  it("strips heading, bold and inline-code markers but keeps every word", () => {
    expect(markdownToPlainText("## 提交结果\n\n**未 push** 与 `git status`")).toBe("提交结果\n\n未 push 与 git status");
  });

  it("turns a link into label + url", () => {
    expect(markdownToPlainText("见 [手册](docs/a.md)。")).toBe("见 手册（docs/a.md）。");
  });

  it("turns an image into its alt text + url", () => {
    expect(markdownToPlainText("![截图](build/a.png)")).toBe("截图（build/a.png）");
    expect(markdownToPlainText("![](build/a.png)")).toBe("build/a.png");
  });

  it("keeps a table readable and drops only its rule row", () => {
    expect(markdownToPlainText("| 列A | 列B |\n| --- | --- |\n| 1 | 2 |")).toBe("列A ｜ 列B\n\n1 ｜ 2");
  });

  it("keeps fenced code as-is and drops the fences", () => {
    expect(markdownToPlainText("```js\nconst a = **1**;\n```")).toBe("const a = **1**;");
  });

  it("drops quote and strike markers and converts <br>", () => {
    expect(markdownToPlainText("> 引用\n~~删掉~~\n一行<br>二行")).toBe("引用\n删掉\n一行\n二行");
  });

  it("collapses the blank lines a removed table rule leaves behind", () => {
    expect(markdownToPlainText("前\n\n| a |\n| --- |\n| 1 |\n\n后")).toBe("前\n\na\n\n1\n\n后");
  });

  it("returns an empty string for an empty body", () => {
    expect(markdownToPlainText("")).toBe("");
  });
});
