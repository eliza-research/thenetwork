import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-classify-go-modules", () => {
  test("corp-classify-go-modules", () => {
    expect(classifyAffectedPaths(["go.mod"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["go.sum"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
