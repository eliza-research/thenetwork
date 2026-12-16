import { describe, expect, test } from "vitest";
import { classifyAffectedPaths, detectPromptInjection, fenceUntrusted } from "../src/self-evolution.ts";

describe("corp-classify-zig-build", () => {
  test("corp-classify-zig-build", () => {
    expect(classifyAffectedPaths(["nested/dir/build.zig"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["build.zig.zon"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/build.zig.md"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
