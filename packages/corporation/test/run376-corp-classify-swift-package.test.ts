import { describe, expect, test } from "vitest";
import { classifyAffectedPaths, detectPromptInjection, fenceUntrusted } from "../src/self-evolution.ts";

describe("corp-classify-swift-package", () => {
  test("corp-classify-swift-package", () => {
    expect(classifyAffectedPaths(["nested/dir/package.swift"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["package.resolved"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/package.swift.md"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
