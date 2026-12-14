import { describe, expect, test } from "vitest";
import { cleanExternalSnippet } from "../src/external-recs/types.ts";

describe("plat-clean-snippet-negative-max", () => {
  test("plat-clean-snippet-negative-max", () => {
    expect(cleanExternalSnippet("hello world", -1)).toBe("");
    expect(cleanExternalSnippet("hello world", 5)).toBe("hello"); expect(cleanExternalSnippet("hello", NaN)).toBe(""); expect(cleanExternalSnippet("hello world", Infinity)).toBe("hello world"); expect(cleanExternalSnippet("hello world", -Infinity)).toBe("");
  });
});
