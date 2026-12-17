import { describe, expect, test } from "vitest";
import { classifyAffectedPaths, detectPromptInjection, fenceUntrusted } from "../src/self-evolution.ts";

describe("corp-classify-helm-chart", () => {
  test("corp-classify-helm-chart", () => {
    expect(classifyAffectedPaths(["nested/dir/chart.yaml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["chart.lock"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/chart.yaml.md"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
