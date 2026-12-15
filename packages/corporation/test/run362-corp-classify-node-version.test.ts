import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-classify-node-version", () => {
  test("corp-classify-node-version", () => {
    expect(classifyAffectedPaths([".nvmrc"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths([".node-version"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
