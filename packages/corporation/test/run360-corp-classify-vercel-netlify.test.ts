import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-classify-vercel-netlify", () => {
  test("corp-classify-vercel-netlify", () => {
    expect(classifyAffectedPaths(["vercel.json"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["netlify.toml"]).pathClass).toBe("CiOrLockfile");
    expect(classifyAffectedPaths(["src/feature.ts"]).pathClass).toBe("RoutineFeature");
  });
});
