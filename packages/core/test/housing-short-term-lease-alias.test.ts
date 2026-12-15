import { describe, expect, it } from "vitest";
import { canonicalizeTagInput } from "../src/tags/canonicalize.ts";

describe("housing lease-term canonicalization", () => {
  it("reads \"short-term lease\" as housing_type:short_term, like \"long-term lease\"", () => {
    expect(canonicalizeTagInput("short-term lease", "housing_type")?.tagId).toBe("housing_type:short_term");
    expect(canonicalizeTagInput("short term lease")?.tagId).toBe("housing_type:short_term");
  });

  it("keeps the neighbouring lease terms unchanged", () => {
    expect(canonicalizeTagInput("long-term lease", "housing_type")?.tagId).toBe("housing_type:long_term_lease");
    expect(canonicalizeTagInput("short-term housing", "housing_type")?.tagId).toBe("housing_type:short_term");
    expect(canonicalizeTagInput("lease takeover", "housing_type")?.tagId).toBe("housing_type:lease_takeover");
  });
});
