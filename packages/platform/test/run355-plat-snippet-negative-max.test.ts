import { describe, expect, test } from "vitest";
import { cleanExternalSnippet } from "../src/external-recs/types.ts";

describe("plat-snippet-negative-max", () => {
  test("plat-snippet-negative-max", () => {
    expect(cleanExternalSnippet("hello world", -1)).toBe("");
    expect(cleanExternalSnippet("hello world", 5)).toBe("hello");
    expect(cleanExternalSnippet("hello world", Number.NaN)).toBe("");
  });
});
