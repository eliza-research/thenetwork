import { describe, expect, test } from "vitest";
import { classifyAffectedPaths, detectPromptInjection, fenceUntrusted } from "../src/self-evolution.ts";

describe("corp-classify-lefthook-precommit", () => {
  test("corp-classify-lefthook-precommit", () => {
    expect(classifyAffectedPaths(["nested/dir/lefthook.yml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths([".pre-commit-config.yaml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/lefthook.yml.md"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
