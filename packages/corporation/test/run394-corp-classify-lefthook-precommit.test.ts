import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-classify-lefthook-precommit", () => {
  test("corp-classify-lefthook-precommit", () => {
    expect(classifyAffectedPaths(["nested/dir/lefthook.yml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths([".pre-commit-config.yaml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/lefthook.yml.md"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["lefthook.yaml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths([".lefthook.yml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["nested/.lefthook.yaml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths([".pre-commit-config.yml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/lefthook.yaml.md"]).pathClass).toBe("RoutineFeature");
  });
});
