import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-classify-cargo-gemfile", () => {
  test("corp-classify-cargo-gemfile", () => {
    expect(classifyAffectedPaths(["Cargo.toml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["Gemfile"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
