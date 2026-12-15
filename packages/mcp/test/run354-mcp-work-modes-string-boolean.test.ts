import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-work-modes-string-boolean", () => {
  test("mcp-work-modes-string-boolean", () => {
    const host = defaultApps().peon;
    const result = checkArgs("manage_domains", { work_modes: { jobsSeeking: "true" } }, ["peon"], host);
    expect(result.ok).toBe(true);
  });
});
