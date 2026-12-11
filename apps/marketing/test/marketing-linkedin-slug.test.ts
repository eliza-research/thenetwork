import { describe, expect, test } from "vitest";
import { canonicalContactHashes, canonicalHandleValues, normalizeLinkedinSlug } from "../src/policy.ts";

describe("marketing LinkedIn slug normalization", () => {
  test("a malformed percent-encoded profile slug is unusable, not a throw", () => {
    expect(normalizeLinkedinSlug("https://www.linkedin.com/in/%E0%A4%A")).toBeNull();
    expect(normalizeLinkedinSlug("https://www.linkedin.com/in/jane%zzdoe")).toBeNull();
    expect(canonicalHandleValues("https://www.linkedin.com/in/%E0%A4%A", "linkedin")).toContain(
      "https://www.linkedin.com/in/%e0%a4%a",
    );
    expect(() =>
      canonicalContactHashes("handle", "https://www.linkedin.com/in/%E0%A4%A", {}, "linkedin"),
    ).not.toThrow();
  });

  test("well-formed encoded slugs still decode", () => {
    expect(normalizeLinkedinSlug("https://www.linkedin.com/in/jane%2Ddoe/")).toBe("jane-doe");
    expect(normalizeLinkedinSlug("linkedin:@Jane-Doe")).toBe("jane-doe");
  });
});
