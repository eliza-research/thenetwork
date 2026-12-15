import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-classify-dockerfile", () => {
  test("corp-classify-dockerfile", () => {
    expect(classifyAffectedPaths(["Dockerfile"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["services/api/Dockerfile.prod"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
