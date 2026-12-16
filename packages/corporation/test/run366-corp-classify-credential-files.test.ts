import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-classify-credential-files", () => {
  test("corp-classify-credential-files", () => {
    expect(classifyAffectedPaths([".netrc"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths([".pypirc"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
