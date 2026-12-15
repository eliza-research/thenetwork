import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-classify-jenkins-buildkite", () => {
  test("corp-classify-jenkins-buildkite", () => {
    expect(classifyAffectedPaths(["Jenkinsfile"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths([".buildkite/pipeline.yml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
