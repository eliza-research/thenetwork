import { describe, expect, test } from "vitest";
import { classifyAffectedPaths, detectPromptInjection, fenceUntrusted } from "../src/self-evolution.ts";

describe("corp-classify-justfile-taskfile", () => {
  test("corp-classify-justfile-taskfile", () => {
    expect(classifyAffectedPaths(["nested/dir/justfile"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["taskfile.yml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/justfile.md"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
