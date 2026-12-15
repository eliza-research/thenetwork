import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-classify-npmrc", () => {
  test("corp-classify-npmrc", () => {
    expect(classifyAffectedPaths([".npmrc"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["packages/app/.pypirc"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
