import { describe, expect, it } from "vitest";
import { canonicalizeTagInput, projectLegacySlug } from "../src/tags/canonicalize.ts";

describe("canonicalizeTagInput facet-prefixed slug", () => {
  it("reads a facet-prefixed spaced/underscored slug as the canonical tag", () => {
    expect(canonicalizeTagInput("interest trail running", "interest")).toEqual({ tagId: "interest:trail_running" });
    expect(canonicalizeTagInput("interest_trail_running")).toEqual({ tagId: "interest:trail_running" });
    expect(canonicalizeTagInput("skill software eng", "skill")).toEqual({ tagId: "skill:software_eng" });
  });
  it("controls: spaced slugs, facet mismatch and unknowns are unchanged", () => {
    expect(canonicalizeTagInput("trail running")).toEqual({ tagId: "interest:trail_running" });
    expect(canonicalizeTagInput("language exchange")).toEqual({ tagId: "interest:language_exchange" });
    expect(canonicalizeTagInput("interest trail running", "skill")).toBeNull();
    expect(canonicalizeTagInput("interest not_a_tag")).toBeNull();
  });
  it("projectLegacySlug trims and case-folds like the other tag readers", () => {
    expect(projectLegacySlug(" Interest:Trail_Running ")).toBe("trail_running");
    expect(projectLegacySlug("interest:trail_running")).toBe("trail_running");
    expect(projectLegacySlug("language:spanish")).toBeNull();
  });
});
