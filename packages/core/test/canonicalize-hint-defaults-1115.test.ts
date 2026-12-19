import { describe, expect, it } from "vitest";
import { canonicalizeTagInput } from "../src/tags/canonicalize.ts";

describe("canonicalizeTagInput hint facet defaults", () => {
  it("keeps the curated hard filter when the phrase slugs straight to the tag", () => {
    expect(canonicalizeTagInput("remote only", "work_mode")).toEqual({
      tagId: "work_mode:remote_only",
      defaultFilter: "hard",
    });
    expect(canonicalizeTagInput("remote only")).toEqual({
      tagId: "work_mode:remote_only",
      defaultFilter: "hard",
    });
  });
  it("keeps the curated polarity and hard filter for no smoking", () => {
    expect(canonicalizeTagInput("no smoking", "lifestyle")).toEqual({
      tagId: "lifestyle:no_smoking",
      defaultPolarity: "avoids",
      defaultFilter: "hard",
    });
  });
  it("still returns a bare tag when the phrase has no curated defaults", () => {
    expect(canonicalizeTagInput("bouldering", "interest")).toEqual({ tagId: "interest:bouldering" });
  });
});
