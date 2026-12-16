import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-classify-renovate-config", () => {
  test("corp-classify-renovate-config", () => {
    expect(classifyAffectedPaths(["renovate.json"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths([".renovaterc.json"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["renovate.json5"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths([".renovaterc"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths([".gitlab/renovate.json"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["packages/ui/renovate.json"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["src/renovate-notes.md"]).pathClass).not.toBe("CiOrLockfile");
  });
});
