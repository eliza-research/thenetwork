import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-classify-gradle-settings", () => {
  test("corp-classify-gradle-settings", () => {
    expect(classifyAffectedPaths(["nested/dir/settings.gradle"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["gradle.properties"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/settings.gradle.md"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["nested/dir/settings.gradle.kts"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/settings.gradle.kts.md"]).pathClass).toBe("RoutineFeature");
  });
});
