import { describe, expect, it } from "vitest";
import {
  isLocalImageTarget,
  splitLocalImages,
  type LocalImageResolution,
} from "../src/adapter/outbound-images.js";

/** Resolver that treats every target as an existing file under a fake cwd. */
function allImages(path = "/ws/build/shots/a.png"): (target: string) => LocalImageResolution {
  return () => ({ kind: "image", path });
}

describe("isLocalImageTarget", () => {
  it("treats relative and absolute paths as local", () => {
    expect(isLocalImageTarget("build/shots/ui_scale_200.png")).toBe(true);
    expect(isLocalImageTarget("./shots/a.png")).toBe(true);
    expect(isLocalImageTarget("/home/u/a.png")).toBe(true);
  });

  it("treats http(s), data and protocol-relative URLs as remote", () => {
    expect(isLocalImageTarget("https://example.com/a.png")).toBe(false);
    expect(isLocalImageTarget("http://example.com/a.png")).toBe(false);
    expect(isLocalImageTarget("data:image/png;base64,AAAA")).toBe(false);
    expect(isLocalImageTarget("//cdn.example.com/a.png")).toBe(false);
  });

  it("does not mistake a Windows drive path for a URL scheme", () => {
    expect(isLocalImageTarget("C:\\shots\\a.png")).toBe(true);
    expect(isLocalImageTarget("D:/shots/a.png")).toBe(true);
  });
});

describe("splitLocalImages", () => {
  it("lifts a local image out of the body", () => {
    const result = splitLocalImages("200% 截帧见下方\n\n![工作台 200%](build/shots/ui_scale_200.png)", allImages());
    expect(result.images).toEqual([{ path: "/ws/build/shots/a.png", name: "a.png" }]);
    expect(result.text).toBe("200% 截帧见下方");
  });

  it("accepts the angle-bracket form the GUI recommends for paths with spaces", () => {
    const seen: string[] = [];
    const result = splitLocalImages(
      "![shot](<build/shots/my shot.png>)",
      (target) => {
        seen.push(target);
        return { kind: "image", path: "/ws/build/shots/my shot.png" };
      },
    );
    expect(seen).toEqual(["build/shots/my shot.png"]);
    expect(result.images).toHaveLength(1);
    expect(result.text).toBe("");
  });

  it("leaves remote images in the Markdown", () => {
    const body = "![logo](https://example.com/logo.png)";
    const result = splitLocalImages(body, allImages());
    expect(result.text).toBe(body);
    expect(result.images).toEqual([]);
  });

  it("replaces an unusable local image with a note instead of a placeholder", () => {
    const result = splitLocalImages(
      "Before\n![缺失图](build/shots/gone.png)\nAfter",
      () => ({ kind: "unavailable", reason: "图片不存在" }),
    );
    expect(result.images).toEqual([]);
    expect(result.text).toBe("Before\n（图片不存在：缺失图）\nAfter");
  });

  it("falls back to the path when the alt text is empty", () => {
    const result = splitLocalImages(
      "![](build/shots/gone.png)",
      () => ({ kind: "unavailable", reason: "图片过大" }),
    );
    expect(result.text).toBe("（图片过大：build/shots/gone.png）");
  });

  it("keeps non-image local references untouched", () => {
    const body = "![报告](build/report.pdf)";
    const result = splitLocalImages(body, () => ({ kind: "other" }));
    expect(result.text).toBe(body);
    expect(result.images).toEqual([]);
  });

  it("preserves order and collapses the blank lines left behind", () => {
    const result = splitLocalImages(
      "A\n\n![one](a.png)\n\n![two](b.png)\n\nB",
      (target) => ({ kind: "image", path: `/ws/${target}` }),
    );
    expect(result.images.map((image) => image.name)).toEqual(["a.png", "b.png"]);
    expect(result.text).toBe("A\n\nB");
  });

  it("returns the body unchanged when nothing was lifted", () => {
    const body = "纯文本\n\n\n\n带空行";
    const result = splitLocalImages(body, allImages());
    expect(result.text).toBe(body);
  });
});
