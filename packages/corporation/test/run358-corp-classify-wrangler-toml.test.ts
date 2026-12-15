import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-classify-wrangler-toml", () => {
  test("corp-classify-wrangler-toml", () => {
    expect(classifyAffectedPaths(["wrangler.toml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["fly.toml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
