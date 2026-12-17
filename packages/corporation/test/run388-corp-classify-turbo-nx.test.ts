import { describe, expect, test } from "vitest";
import { classifyAffectedPaths, detectPromptInjection, fenceUntrusted } from "../src/self-evolution.ts";

describe("corp-classify-turbo-nx", () => {
  test("corp-classify-turbo-nx", () => {
    expect(classifyAffectedPaths(["nested/dir/turbo.json"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["nx.json"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/turbo.json.md"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
