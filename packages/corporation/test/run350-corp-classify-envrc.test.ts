import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-classify-envrc", () => {
  test("corp-classify-envrc", () => {
    expect(classifyAffectedPaths([".envrc"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["services/api/.envrc"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
