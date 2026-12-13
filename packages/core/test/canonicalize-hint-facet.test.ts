import { describe, expect, it } from "vitest";
import { canonicalizeTagInput } from "../src/tags/canonicalize.ts";

describe("canonicalizeTagInput hint facet", () => {
  it("does not return an exact tag from a different facet than the hint", () => {
    expect(canonicalizeTagInput("interest:bouldering", "skill")).toBeNull();
  });
  it("still returns an exact tag in the hinted facet and without a hint", () => {
    expect(canonicalizeTagInput("interest:bouldering", "interest")).toEqual({ tagId: "interest:bouldering" });
    expect(canonicalizeTagInput("interest:bouldering")).toEqual({ tagId: "interest:bouldering" });
    expect(canonicalizeTagInput("bouldering", "interest")).toEqual({ tagId: "interest:bouldering" });
  });
});
