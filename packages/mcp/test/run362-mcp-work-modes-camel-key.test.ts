import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-work-modes-camel-key", () => {
  test("mcp-work-modes-camel-key", () => {
    const host = defaultApps().peon;
    const result = checkArgs("manage_domains", { workModes: { jobsSeeking: true } }, ["peon"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.domains?.workModes).toEqual({ jobsSeeking: true });
  });
});
