import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-domains-work-modes-camel", () => {
  test("mcp-domains-work-modes-camel", () => {
    const host = defaultApps().ntwrk;
    const input = Object.freeze({"workModes": {"jobsSeeking": true}});
    const result = checkArgs("manage_domains", input, ["ntwrk"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.domains?.workModes).toEqual({"jobsSeeking": true});
    expect("workModes" in input).toBe(true);
    expect("work_modes" in input).toBe(false);
  });
});
