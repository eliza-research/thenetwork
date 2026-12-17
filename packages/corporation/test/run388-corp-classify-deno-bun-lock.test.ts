import { describe, expect, test } from "vitest";
import { classifyAffectedPaths, detectPromptInjection, fenceUntrusted } from "../src/self-evolution.ts";

describe("corp-classify-deno-bun-lock", () => {
  test("corp-classify-deno-bun-lock", () => {
    expect(classifyAffectedPaths(["nested/dir/deno.lock"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["bun.lock"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/deno.lock.md"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
