import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-classify-codeowners", () => {
  test("corp-classify-codeowners", () => {
    expect(classifyAffectedPaths(["CODEOWNERS"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths([".github/CODEOWNERS"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
