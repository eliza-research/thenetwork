import { describe, expect, test } from "vitest";
import { classifyAffectedPaths, detectPromptInjection, fenceUntrusted } from "../src/self-evolution.ts";

describe("corp-classify-uv-pdm-python", () => {
  test("corp-classify-uv-pdm-python", () => {
    expect(classifyAffectedPaths(["nested/dir/uv.lock"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["pdm.lock"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/uv.lock.md"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["pyproject.toml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["nested/dir/pyproject.toml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/pyproject.toml.md"]).pathClass).toBe("RoutineFeature");
  });
});
