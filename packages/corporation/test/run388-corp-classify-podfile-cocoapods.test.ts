import { describe, expect, test } from "vitest";
import { classifyAffectedPaths, detectPromptInjection, fenceUntrusted } from "../src/self-evolution.ts";

describe("corp-classify-podfile-cocoapods", () => {
  test("corp-classify-podfile-cocoapods", () => {
    expect(classifyAffectedPaths(["nested/dir/podfile"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["podfile.lock"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/podfile.md"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
