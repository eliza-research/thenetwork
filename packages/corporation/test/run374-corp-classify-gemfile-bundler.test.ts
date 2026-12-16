import { describe, expect, test } from "vitest";
import { classifyAffectedPaths, detectPromptInjection, fenceUntrusted } from "../src/self-evolution.ts";

describe("corp-classify-gemfile-bundler", () => {
  test("corp-classify-gemfile-bundler", () => {
    expect(classifyAffectedPaths(["nested/dir/gemfile"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["gemfile.lock"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/gemfile.md"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
