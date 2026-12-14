import { describe, expect, test } from "vitest";
import { canonicalizeLegacyTag, canonicalizeTagInput } from "../src/tags/canonicalize.ts";

describe("tag input colon spellings", () => {
  test("a fullwidth colon reads as the tag separator", () => {
    expect(canonicalizeTagInput("interest：bouldering")?.tagId).toBe("interest:bouldering");
    expect(canonicalizeLegacyTag("interest：bouldering")).toBe("interest:bouldering");
  });

  test("the plain colon and unknown tags keep their reading", () => {
    expect(canonicalizeTagInput("interest:bouldering")?.tagId).toBe("interest:bouldering");
    expect(canonicalizeTagInput("interest：no_such_tag")).toBeNull();
  });
});
