import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-classify-azure-travis", () => {
  test("corp-classify-azure-travis", () => {
    expect(classifyAffectedPaths(["azure-pipelines.yml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths([".travis.yml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
