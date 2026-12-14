import { describe, expect, test } from "vitest";
import { extractRuntimeConfigDiffsFromPatch } from "./ci-tier-guard.ts";

describe("extractRuntimeConfigDiffsFromPatch header lines", () => {
  test("a header-shaped added line inside a hunk keeps the real file", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1 +1,2 @@",
      "+++ b/src/fake.ts",
      '+const systemPrompt = "x";',
    ].join("\n");
    const found = extractRuntimeConfigDiffsFromPatch(diff);
    expect(found.map(f => [f.kind, f.target])).toEqual([["prompt", "src/a.ts"]]);
  });

  test("real headers still switch files and context lines do not count", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1 +1 @@",
      " const systemPrompt = \"context\";",
      "diff --git a/src/b.ts b/src/b.ts",
      "--- a/src/b.ts",
      "+++ b/src/b.ts",
      "@@ -1 +1 @@",
      "-const MATCH_WEIGHTS = {};",
    ].join("\n");
    const found = extractRuntimeConfigDiffsFromPatch(diff);
    expect(found.map(f => [f.kind, f.target])).toEqual([["matching_weight", "src/b.ts"]]);
  });
});
