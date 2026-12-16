import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-classify-gradle-maven", () => {
  test("corp-classify-gradle-maven", () => {
    expect(classifyAffectedPaths(["build.gradle"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["pom.xml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
