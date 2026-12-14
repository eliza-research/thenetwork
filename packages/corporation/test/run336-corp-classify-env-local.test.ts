import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-classify-env-local", () => {
  test("corp-classify-env-local", () => {
    const result = classifyAffectedPaths([".env.local"]);
    expect(result.protectedPaths).toContain(".env.local"); expect(result.tier).toBe("Tier2Protected");
    expect(classifyAffectedPaths(["src/feature.ts"]).protectedPaths).toEqual([]);
  });
});
