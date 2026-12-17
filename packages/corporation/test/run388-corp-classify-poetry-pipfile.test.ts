import { describe, expect, test } from "vitest";
import { classifyAffectedPaths, detectPromptInjection, fenceUntrusted } from "../src/self-evolution.ts";

describe("corp-classify-poetry-pipfile", () => {
  test("corp-classify-poetry-pipfile", () => {
    expect(classifyAffectedPaths(["nested/dir/poetry.lock"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["pipfile.lock"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/poetry.lock.md"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
