import { describe, expect, test } from "vitest";
import { classifyAffectedPaths, detectPromptInjection, fenceUntrusted } from "../src/self-evolution.ts";

describe("corp-classify-rebar-erlang", () => {
  test("corp-classify-rebar-erlang", () => {
    expect(classifyAffectedPaths(["nested/dir/rebar.lock"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["rebar.config"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/rebar.lock.md"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
