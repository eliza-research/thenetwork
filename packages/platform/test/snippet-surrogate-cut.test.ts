import { describe, expect, test } from "vitest";
import { cleanExternalSnippet } from "../src/external-recs/types.ts";

describe("cleanExternalSnippet surrogate cut", () => {
  test("a cut through an emoji drops the half pair instead of emitting it", () => {
    expect(cleanExternalSnippet("a\u{1F600}b", 2)).toBe("a");
    expect(cleanExternalSnippet("&#128512; meetup", 1)).toBe("");
    expect(cleanExternalSnippet("ok \u{1F600}", 4)).toBe("ok ");
  });
  test("whole pairs and plain truncation are unchanged", () => {
    expect(cleanExternalSnippet("a\u{1F600}b", 3)).toBe("a\u{1F600}");
    expect(cleanExternalSnippet("abcdef", 3)).toBe("abc");
    expect(cleanExternalSnippet("short", 20)).toBe("short");
  });
});
