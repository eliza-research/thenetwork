import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-work-modes-snake-keys", () => {
  test("mcp-work-modes-snake-keys", () => {
    const host = defaultApps().peon;
    const result = checkArgs("manage_domains", { work_modes: { jobs_seeking: true } }, ["peon"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.domains?.workModes?.jobsSeeking).toBe(true);
  });
});
