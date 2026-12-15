import { describe, expect, it } from "vitest";
import { canonicalizeTagInput } from "../src/tags/canonicalize.ts";

describe("housing_type:short_term alias", () => {
  it("canonicalizes 'short term lease' to housing_type:short_term", () => {
    const result = canonicalizeTagInput("short term lease");
    expect(result?.tagId).toBe("housing_type:short_term");
  });
  it("canonicalizes 'short term' to housing_type:short_term", () => {
    const result = canonicalizeTagInput("short term");
    expect(result?.tagId).toBe("housing_type:short_term");
  });
  it("canonicalizes 'short-term' to housing_type:short_term", () => {
    const result = canonicalizeTagInput("short-term");
    expect(result?.tagId).toBe("housing_type:short_term");
  });
});
