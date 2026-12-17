import { describe, expect, test } from "vitest";
import { classifyAffectedPaths, detectPromptInjection, fenceUntrusted } from "../src/self-evolution.ts";

describe("corp-classify-conda-environment", () => {
  test("corp-classify-conda-environment", () => {
    expect(classifyAffectedPaths(["nested/dir/environment.yml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["conda-lock.yml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/environment.yml.md"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["environment.yaml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["nested/conda-lock.yaml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/environment.yaml.md"]).pathClass).toBe("RoutineFeature");
  });
});
