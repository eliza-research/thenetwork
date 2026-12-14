import { describe, expect, test } from "vitest";
import { cleanExternalSnippet } from "../src/external-recs/types.ts";

describe("platform-clean-snippet-surrogate-slice", () => {
  test("platform-clean-snippet-surrogate-slice", () => {
    const out = cleanExternalSnippet("ab\u{1F600}cd", 3); expect(out).toBe("ab"); expect([...out].length).toBe(2);
    expect(cleanExternalSnippet("hello world", 5)).toBe("hello"); expect(cleanExternalSnippet("hello", NaN)).toBe("");
  });
});
