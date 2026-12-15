import { describe, expect, test } from "vitest";
import { cleanExternalSnippet } from "../src/external-recs/types.ts";

describe("plat-snippet-entity-case", () => {
  test("plat-snippet-entity-case", () => {
    expect(cleanExternalSnippet("fish &AMP; chips", 100)).toBe("fish & chips");
    expect(cleanExternalSnippet("a &LT; b", 100)).toBe("a < b");
    expect(cleanExternalSnippet("fish &amp; chips", 100)).toBe("fish & chips");
  });
});
