import { describe, expect, it } from "vitest";
import { classifyAffectedPaths, normalizeRepoPath } from "../src/self-evolution.ts";

describe("normalizeRepoPath absolute paths", () => {
  it("flags a leading-slash absolute path as a traversal escape, like a drive letter", () => {
    expect(normalizeRepoPath("/etc/passwd")).toEqual({
      normalized: "etc/passwd",
      traversalEscape: true,
    });
    expect(normalizeRepoPath("//packages/ui/button.tsx").traversalEscape).toBe(true);
    expect(normalizeRepoPath("C:/etc/passwd").traversalEscape).toBe(true);
    expect(normalizeRepoPath("packages/ui/button.tsx")).toEqual({
      normalized: "packages/ui/button.tsx",
      traversalEscape: false,
    });
  });

  it("classifies an absolute path fail-closed instead of by its stripped content", () => {
    const cls = classifyAffectedPaths(["/etc/passwd"]);
    expect(cls.tier).toBe("Tier2Protected");
    expect(cls.autoMergeAllowed).toBe(false);
  });
});
