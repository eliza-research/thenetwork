import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-classify-fly-render-deploy", () => {
  test("corp-classify-fly-render-deploy", () => {
    expect(classifyAffectedPaths(["nested/dir/fly.toml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["render.yaml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/fly.toml.md"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
