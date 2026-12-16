import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-classify-composer-mix", () => {
  test("corp-classify-composer-mix", () => {
    expect(classifyAffectedPaths(["composer.json"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["mix.exs"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["services/api/composer.json"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["apps/web/mix.exs"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["composer.lock"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["apps/web/mix.lock"]).pathClass).toBe("CiOrLockfile");
  });
});
