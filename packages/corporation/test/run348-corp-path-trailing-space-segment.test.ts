import { describe, expect, test } from "vitest";
import { classifyAffectedPaths, normalizeRepoPath } from "../src/self-evolution.ts";

describe("corp-path-trailing-space-segment", () => {
  test("corp-path-trailing-space-segment", () => {
    expect(normalizeRepoPath("packages/core/src/policy.ts ").normalized).toBe("packages/core/src/policy.ts");
    expect(classifyAffectedPaths(["packages/core/src/policy.ts "]).pathClass).toBe("AgePolicy");
  });
});
