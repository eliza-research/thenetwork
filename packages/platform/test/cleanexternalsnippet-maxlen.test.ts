import { describe, expect, it } from "vitest";
import { cleanExternalSnippet } from "../src/external-recs/types.ts";

describe("cleanExternalSnippet max length", () => {
  it("a negative, NaN or negative-infinity cap keeps nothing instead of trimming from the end", () => {
    expect(cleanExternalSnippet("hello world", -1)).toBe("");
    expect(cleanExternalSnippet("hello world", Number.NaN)).toBe("");
    expect(cleanExternalSnippet("hello world", Number.NEGATIVE_INFINITY)).toBe("");
  });

  it("a positive-infinity cap keeps the whole cleaned snippet", () => {
    expect(cleanExternalSnippet("<b>hello</b>   world", Number.POSITIVE_INFINITY)).toBe("hello world");
  });

  it("a fractional cap floors and a normal cap still truncates", () => {
    expect(cleanExternalSnippet("hello world", 5.9)).toBe("hello");
    expect(cleanExternalSnippet("<b>hello</b>   world", 5)).toBe("hello");
    expect(cleanExternalSnippet("hello", 0)).toBe("");
  });
});
