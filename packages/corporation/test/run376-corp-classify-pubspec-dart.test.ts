import { describe, expect, test } from "vitest";
import { classifyAffectedPaths, detectPromptInjection, fenceUntrusted } from "../src/self-evolution.ts";

describe("corp-classify-pubspec-dart", () => {
  test("corp-classify-pubspec-dart", () => {
    expect(classifyAffectedPaths(["nested/dir/pubspec.yaml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["pubspec.lock"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/pubspec.yaml.md"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
