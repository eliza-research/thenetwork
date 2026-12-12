import { describe, expect, test } from "vitest";
import { canonicalHandleValues, normalizeLinkedinSlug } from "../src/policy.ts";

describe("normalizeLinkedinSlug malformed profile URLs", () => {
  test("returns null instead of throwing on malformed percent-encoding", () => {
    expect(normalizeLinkedinSlug("https://www.linkedin.com/in/%E0%A4%A")).toBeNull();
    expect(() =>
      canonicalHandleValues("https://www.linkedin.com/in/%E0%A4%A", "linkedin"),
    ).not.toThrow();
  });

  test("rejects slugs whose decoded form contains a path separator", () => {
    expect(normalizeLinkedinSlug("https://www.linkedin.com/in/jane%2Fdoe")).toBeNull();
  });

  test("still decodes a valid percent-encoded slug", () => {
    expect(normalizeLinkedinSlug("https://www.linkedin.com/in/jos%C3%A9-garc%C3%ADa")).toBe("josé-garcía");
    expect(normalizeLinkedinSlug("https://www.linkedin.com/in/jane-doe/")).toBe("jane-doe");
  });
});
