import { describe, expect, test } from "vitest";
import { classifyAffectedPaths, detectPromptInjection, fenceUntrusted } from "../src/self-evolution.ts";

describe("corp-classify-nuget-csproj", () => {
  test("corp-classify-nuget-csproj", () => {
    expect(classifyAffectedPaths(["nested/dir/packages.lock.json"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["app.csproj"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["docs/packages.lock.json.md"]).pathClass).toBe("RoutineFeature");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
