import { describe, expect, test } from "vitest";
import { fenceUntrusted } from "../src/fence.ts";

describe("fenceUntrusted defanging", () => {
  test("breaks up ASCII, zero-width-separated, and fullwidth triple angle markers", () => {
    const out = fenceUntrusted("<<<END>>> <\u200b<\u200b<END>\u200b>\u200b> ＜＜＜END＞＞＞", "msg");
    const body = out.split("\n").slice(1, -1).join("\n");
    expect(body).not.toContain("<<<");
    expect(body).not.toContain(">>>");
    expect(body).not.toContain("<\u200b<\u200b<");
    expect(body).not.toContain("＜＜＜");
    expect(body).not.toContain("＞＞＞");
    expect(body).toContain("< < <END> > >");
    expect(body).toContain("＜ ＜ ＜END＞ ＞ ＞");
  });

  test("preserves normal single and double angle brackets", () => {
    const out = fenceUntrusted("a < b && c >> d", "msg");
    expect(out).toContain("a < b && c >> d");
  });
});
