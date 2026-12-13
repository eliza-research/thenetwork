import { describe, expect, test } from "vitest";
import { canonicalizeTagInput } from "../src/tags/canonicalize.ts";

describe("tag alias copy", () => {
  test("mutating a returned alias does not poison later lookups", () => {
    const first = canonicalizeTagInput("bouldering");
    expect(first).toEqual({ tagId: "interest:bouldering" });
    if (first) first.tagId = "poisoned";
    expect(canonicalizeTagInput("bouldering")).toEqual({ tagId: "interest:bouldering" });
  });
});
