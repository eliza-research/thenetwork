import { expect, test } from "vitest";
import { cleanExternalSnippet } from "../src/external-recs/types.ts";

test("truncation never leaves half of a surrogate pair", () => {
  expect(cleanExternalSnippet("ab\u{1F600}cd", 3)).toBe("ab");
  expect(cleanExternalSnippet("ab\u{1F600}cd", 4)).toBe("ab\u{1F600}");
  expect(cleanExternalSnippet("abcdef", 3)).toBe("abc");
});

test("a negative or NaN limit keeps nothing, not almost everything", () => {
  expect(cleanExternalSnippet("abcdef", -1)).toBe("");
  expect(cleanExternalSnippet("abcdef", Number.NaN)).toBe("");
  expect(cleanExternalSnippet("abcdef", Infinity)).toBe("abcdef");
});
