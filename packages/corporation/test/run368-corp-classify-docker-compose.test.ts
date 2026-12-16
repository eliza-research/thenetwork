import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-classify-docker-compose", () => {
  test("corp-classify-docker-compose", () => {
    expect(classifyAffectedPaths(["Dockerfile"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docker-compose.yml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
