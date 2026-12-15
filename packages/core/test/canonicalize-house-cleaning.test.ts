import { describe, expect, it } from "vitest";
import { canonicalizeTagInput } from "../src/tags/canonicalize.ts";

describe("canonicalizeTagInput house cleaning aliases", () => {
  it("reads common house cleaning phrases as service_type:house_cleaning", () => {
    for (const phrase of [
      "house cleaning",
      "home cleaning",
      "housekeeper",
      "housekeepers",
      "housekeeping",
      "deep clean",
      "deep cleaning",
      "move-out cleaning",
    ]) {
      expect(canonicalizeTagInput(phrase)).toEqual({ tagId: "service_type:house_cleaning" });
      expect(canonicalizeTagInput(phrase, "service_type")).toEqual({ tagId: "service_type:house_cleaning" });
    }
  });

  it("keeps sibling service aliases and the facet hint intact", () => {
    expect(canonicalizeTagInput("plumber")).toEqual({ tagId: "service_type:plumbing" });
    expect(canonicalizeTagInput("movers")).toEqual({ tagId: "service_type:moving_help" });
    expect(canonicalizeTagInput("housekeeping", "interest")).toBeNull();
  });
});
