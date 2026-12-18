import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-classify-compose-terraform", () => {
  test("corp-classify-compose-terraform", () => {
    expect(classifyAffectedPaths(["docker-compose.yml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["infra/main.tf"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["compose.yaml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["infra/docker-compose.yml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docker-compose.override.yml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["infra/prod.tfvars"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docker-compose.yml.bak"]).pathClass).toBe("RoutineFeature");
  });
});
