import { describe, expect, test } from "vitest";
import { cleanExternalSnippet } from "../src/external-recs/types.ts";

describe("plat-snippet-control-chars", () => {
  test("plat-snippet-control-chars", () => {
    expect(cleanExternalSnippet("a\u0000b\u0007c\u001fd", 100)).toBe("a b c d");
    expect(cleanExternalSnippet("hello world", 100)).toBe("hello world");
    expect(cleanExternalSnippet("a\u0080b\u009fc\u202ed", 100)).toBe("a b c d"); expect(cleanExternalSnippet("Hello World ABC xyz", 100)).toBe("Hello World ABC xyz");
  });
});
