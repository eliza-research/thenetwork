import { describe, expect, test } from "vitest";
import { normalizeRepoPath } from "../src/self-evolution.ts";

describe("corp-normalize-repo-path-absolute", () => {
  test("corp-normalize-repo-path-absolute", () => {
    expect(normalizeRepoPath("/etc/passwd").traversalEscape).toBe(true);
    expect(normalizeRepoPath("packages/core/src/policy.ts")).toEqual({ normalized: "packages/core/src/policy.ts", traversalEscape: false });
  });
});
