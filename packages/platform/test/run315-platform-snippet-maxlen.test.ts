import { describe, expect, test } from "vitest";
import { cleanExternalSnippet } from "../src/external-recs/types.ts";

describe("platform-snippet-maxlen", () => {
  test("platform-snippet-maxlen", () => {
    expect(cleanExternalSnippet("hello world", -1)).toBe("");
    expect(cleanExternalSnippet("a\u{1F600}b", 2)).toBe("a");
  });
});
