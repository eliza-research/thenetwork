import { describe, expect, it } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("classifyAffectedPaths duplicate protected entries", () => {
  it("lists each protected path and runtime config once across canonical spellings", () => {
    const result = classifyAffectedPaths(
      [
        "packages/core/src/policy.ts",
        "./packages/core/src/policy.ts",
        "/packages//core/src/policy.ts",
        "packages/core/src/guard.ts",
        "packages/ui/src/calendar-button.tsx",
      ],
      [
        { kind: "safety_policy", target: "config/age.json" },
        { kind: "safety_policy", target: "./config//age.json" },
        { kind: "lockfile", target: "pnpm-lock.yaml" },
      ],
    );

    expect(result.protectedPaths).toEqual([
      "packages/core/src/policy.ts",
      "packages/core/src/guard.ts",
    ]);
    expect(result.protectedConfigs).toEqual([
      "safety_policy:config/age.json",
      "lockfile:pnpm-lock.yaml",
    ]);
  });

  it("keeps distinct protected paths in first-seen order", () => {
    const result = classifyAffectedPaths([
      "packages/core/src/guard.ts",
      "packages/core/src/policy.ts",
      "packages/core/src/guard.ts",
    ]);

    expect(result.protectedPaths).toEqual([
      "packages/core/src/guard.ts",
      "packages/core/src/policy.ts",
    ]);
    expect(result.tier).toBe("Tier2Protected");
  });
});
