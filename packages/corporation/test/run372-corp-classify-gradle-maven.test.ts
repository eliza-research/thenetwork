import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-classify-gradle-maven", () => {
  test("corp-classify-gradle-maven", () => {
    expect(classifyAffectedPaths(["build.gradle"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["pom.xml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["services/api/pom.xml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["modules/core/build.gradle"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["build.gradle.kts"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["modules/core/settings.gradle.kts"]).pathClass).toBe("CiOrLockfile");
  });
});
