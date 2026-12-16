import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-classify-requirements-pipfile", () => {
  test("corp-classify-requirements-pipfile", () => {
    expect(classifyAffectedPaths(["requirements.txt"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["Pipfile"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
