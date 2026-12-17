import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-classify-ci-providers", () => {
  test("corp-classify-ci-providers", () => {
    expect(classifyAffectedPaths([".circleci/config.yml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["azure-pipelines.yml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["nested/azure-pipelines.yml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["azure-pipelines.yaml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["nested/azure-pipelines.yaml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths([".travis.yml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["nested/.travis.yml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["bitbucket-pipelines.yml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["nested/bitbucket-pipelines.yml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["azure-pipelines.yml.bak"]).pathClass).toBe("RoutineFeature");
  });
});
