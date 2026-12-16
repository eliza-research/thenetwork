import { describe, expect, test } from "vitest";
import { wordmarkHref } from "../src/components/Wordmark.tsx";

describe("ui-wordmark-blank-href", () => {
  test("ui-wordmark-blank-href", () => {
    expect(wordmarkHref("")).toBe("/");
    expect(wordmarkHref("   ")).toBe("/");
    expect(wordmarkHref("\u200b")).toBe("/");
    expect(wordmarkHref("\u2060")).toBe("/");
    expect(wordmarkHref(null)).toBe("/");
    expect(wordmarkHref(undefined)).toBe("/");
    expect(wordmarkHref(" /about ")).toBe("/about");
  });
});
