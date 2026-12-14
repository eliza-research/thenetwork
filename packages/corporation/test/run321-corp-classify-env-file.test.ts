import { describe, expect, test } from "vitest";
import { classifyAffectedPaths } from "../src/self-evolution.ts";

describe("corp-classify-env-file", () => {
  test("corp-classify-env-file", () => {
    expect(classifyAffectedPaths(["packages/mcp/.env"]).protectedPaths).toContain("packages/mcp/.env");
    expect(classifyAffectedPaths([".env.production"]).protectedPaths).toContain(".env.production");
    expect(classifyAffectedPaths(["packages/mcp/src/util.ts"]).protectedPaths).toEqual([]);
  });
});
