import { describe, expect, test } from "vitest";
import { classifyAffectedPaths, detectPromptInjection, fenceUntrusted } from "../src/self-evolution.ts";

describe("corp-classify-sbt-bazel", () => {
  test("corp-classify-sbt-bazel", () => {
    expect(classifyAffectedPaths(["nested/dir/build.sbt"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["module.bazel"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/build.sbt.md"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
