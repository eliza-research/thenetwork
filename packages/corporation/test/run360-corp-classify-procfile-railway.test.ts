import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-classify-procfile-railway", () => {
  test("corp-classify-procfile-railway", () => {
    expect(classifyAffectedPaths(["Procfile"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["railway.json"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
