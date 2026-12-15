import { describe, expect, test } from "vitest";
import { normalizeRepoPath } from "../src/self-evolution.ts";

describe("corp-path-trailing-dot-segment", () => {
  test("corp-path-trailing-dot-segment", () => {
    expect(normalizeRepoPath("packages/core/src/policy.ts.")).toEqual({ normalized: "packages/core/src/policy.ts", traversalEscape: false });
    expect(normalizeRepoPath("packages/core/src/policy.ts")).toEqual({ normalized: "packages/core/src/policy.ts", traversalEscape: false });
    expect(normalizeRepoPath("../policy.ts").traversalEscape).toBe(true);
  });
});
