import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-classify-bun-lockb", () => {
  test("corp-classify-bun-lockb", () => {
    expect(classifyAffectedPaths(["bun.lockb"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["packages/app/bun.lockb"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
