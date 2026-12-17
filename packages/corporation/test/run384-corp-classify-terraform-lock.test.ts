import { describe, expect, test } from "vitest";
import { classifyAffectedPaths, detectPromptInjection, fenceUntrusted } from "../src/self-evolution.ts";

describe("corp-classify-terraform-lock", () => {
  test("corp-classify-terraform-lock", () => {
    expect(classifyAffectedPaths(["nested/dir/.terraform.lock.hcl"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["terraform.tfvars"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/.terraform.lock.hcl.md"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
