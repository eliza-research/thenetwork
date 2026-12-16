import { describe, expect, test } from "vitest";
import { classifyAffectedPaths, detectPromptInjection, fenceUntrusted } from "../src/self-evolution.ts";

describe("corp-classify-nix-flake", () => {
  test("corp-classify-nix-flake", () => {
    expect(classifyAffectedPaths(["nested/dir/flake.nix"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["default.nix"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/flake.nix.md"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
