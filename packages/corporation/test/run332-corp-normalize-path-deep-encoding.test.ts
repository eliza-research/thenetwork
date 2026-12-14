import { describe, expect, test } from "vitest";
import { normalizeRepoPath } from "../src/self-evolution.ts";

describe("corp-normalize-path-deep-encoding", () => {
  test("corp-normalize-path-deep-encoding", () => {
    const deep = "%2525252e%2525252e%2525252fetc%2525252fpasswd"; expect(normalizeRepoPath(deep).traversalEscape).toBe(true);
    expect(normalizeRepoPath("packages/core/src/policy.ts")).toEqual({ normalized: "packages/core/src/policy.ts", traversalEscape: false }); expect(normalizeRepoPath("%2e%2e%2fetc").traversalEscape).toBe(true);
  });
});
