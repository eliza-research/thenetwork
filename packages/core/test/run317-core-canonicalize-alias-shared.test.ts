import { describe, expect, test } from "vitest";
import { canonicalizeTagInput } from "../src/tags/canonicalize.ts";

describe("core-canonicalize-alias-shared", () => {
  test("core-canonicalize-alias-shared", () => {
    const first = canonicalizeTagInput("boulder")!; (first as { tagId: string }).tagId = "interest:hacked";
    expect(canonicalizeTagInput("boulder")?.tagId).toBe("interest:bouldering");
  });
});
