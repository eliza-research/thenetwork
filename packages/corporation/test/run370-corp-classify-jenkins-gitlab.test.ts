import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-classify-jenkins-gitlab", () => {
  test("corp-classify-jenkins-gitlab", () => {
    expect(classifyAffectedPaths(["Jenkinsfile"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths([".gitlab-ci.yml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
