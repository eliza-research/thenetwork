import { describe, expect, test } from "vitest";
import { canonicalizeLegacyTag, canonicalizeTagInput } from "../src/tags/canonicalize.ts";

describe("legacy tag slugs", () => {
  test("a hyphenated slug reads as the underscored tag", () => {
    expect(canonicalizeLegacyTag("trail-running")).toBe("interest:trail_running");
    expect(canonicalizeLegacyTag("interest:trail-running")).toBe("interest:trail_running");
    expect(canonicalizeTagInput("trail-running")?.tagId).toBe("interest:trail_running");
  });

  test("spaced and underscored forms keep resolving", () => {
    expect(canonicalizeLegacyTag("trail_running")).toBe("interest:trail_running");
    expect(canonicalizeLegacyTag("rock climbing")).toBe("interest:climbing");
    expect(canonicalizeLegacyTag("rock-climbing")).toBe("interest:climbing");
  });
});
