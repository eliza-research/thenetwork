import { describe, expect, test } from "vitest";
import { classifyAffectedPaths, detectPromptInjection, fenceUntrusted } from "../src/self-evolution.ts";

describe("corp-classify-go-mod-sum", () => {
  test("corp-classify-go-mod-sum", () => {
    expect(classifyAffectedPaths(["nested/dir/go.mod"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["go.sum"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/go.mod.md"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
