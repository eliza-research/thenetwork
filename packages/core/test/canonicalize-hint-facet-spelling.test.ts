import { describe, expect, test } from "vitest";
import { canonicalizeTagInput } from "../src/tags/canonicalize.ts";
describe("canonicalizeTagInput hint facet spelling", () => {
  test("padded capitalised hint reads canonical, mismatch stays null", () => {
    expect(canonicalizeTagInput("bouldering", " Interest " as never)).toEqual({ tagId: "interest:bouldering" });
    expect(canonicalizeTagInput("bouldering", "skill")).toBeNull();
  });
});
