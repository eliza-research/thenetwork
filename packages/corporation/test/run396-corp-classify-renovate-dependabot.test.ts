import { describe, expect, test } from "vitest";
import { classifyAffectedPaths, detectPromptInjection, fenceUntrusted } from "../src/self-evolution.ts";

describe("corp-classify-renovate-dependabot", () => {
  test("corp-classify-renovate-dependabot", () => {
    expect(classifyAffectedPaths(["nested/dir/renovate.json"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["dependabot.yml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/renovate.json.md"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
