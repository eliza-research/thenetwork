import { describe, expect, test } from "vitest";
import { classifyAffectedPaths, detectPromptInjection, fenceUntrusted } from "../src/self-evolution.ts";

describe("corp-classify-cargo-rust", () => {
  test("corp-classify-cargo-rust", () => {
    expect(classifyAffectedPaths(["nested/dir/cargo.toml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["cargo.lock"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/cargo.toml.md"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
