import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-classify-gitlab-ci", () => {
  test("corp-classify-gitlab-ci", () => {
    expect(classifyAffectedPaths([".gitlab-ci.yml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["Jenkinsfile"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
