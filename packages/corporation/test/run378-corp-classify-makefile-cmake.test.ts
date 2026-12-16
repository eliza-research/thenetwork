import { describe, expect, test } from "vitest";
import { classifyAffectedPaths, detectPromptInjection, fenceUntrusted } from "../src/self-evolution.ts";

describe("corp-classify-makefile-cmake", () => {
  test("corp-classify-makefile-cmake", () => {
    expect(classifyAffectedPaths(["nested/dir/makefile"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["cmakelists.txt"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/makefile.md"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
