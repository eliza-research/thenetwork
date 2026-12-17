import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-classify-renovate-dependabot", () => {
  test("corp-classify-renovate-dependabot", () => {
    expect(classifyAffectedPaths(["nested/dir/renovate.json"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["dependabot.yml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/renovate.json.md"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["renovate.json5"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths([".renovaterc"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["nested/.renovaterc.json"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths([".renovaterc.json5"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["dependabot.yaml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/renovate.json5.md"]).pathClass).toBe("RoutineFeature");
  });
});
