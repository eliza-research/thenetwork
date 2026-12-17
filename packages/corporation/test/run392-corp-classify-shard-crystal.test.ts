import { describe, expect, test } from "vitest";
import { classifyAffectedPaths, detectPromptInjection, fenceUntrusted } from "../src/self-evolution.ts";

describe("corp-classify-shard-crystal", () => {
  test("corp-classify-shard-crystal", () => {
    expect(classifyAffectedPaths(["nested/dir/shard.yml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["shard.lock"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/shard.yml.md"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
