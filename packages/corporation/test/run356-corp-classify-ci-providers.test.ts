import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-classify-ci-providers", () => {
  test("corp-classify-ci-providers", () => {
    expect(classifyAffectedPaths([".circleci/config.yml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["azure-pipelines.yml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
