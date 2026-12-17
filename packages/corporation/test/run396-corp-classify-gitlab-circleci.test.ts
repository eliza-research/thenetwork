import { describe, expect, test } from "vitest";
import { classifyAffectedPaths, detectPromptInjection, fenceUntrusted } from "../src/self-evolution.ts";

describe("corp-classify-gitlab-circleci", () => {
  test("corp-classify-gitlab-circleci", () => {
    expect(classifyAffectedPaths(["nested/dir/.gitlab-ci.yml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths([".circleci/config.yml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/.gitlab-ci.yml.md"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
