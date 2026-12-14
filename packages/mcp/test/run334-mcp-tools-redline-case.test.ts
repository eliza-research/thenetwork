import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts";
import { checkArgs } from "../src/tools.ts";

describe("mcp-tools-redline-case", () => {
  test("mcp-tools-redline-case", () => {
    const host = defaultApps().ntwrk;
    const res = checkArgs("set_red_lines", { redLines: ["Halal", " halal ", "VEGAN"] }, ["ntwrk"], host);
    expect(res.ok).toBe(true); if (res.ok) expect(res.redLines?.redLines).toEqual(["halal", "vegan"]);
    expect(checkArgs("set_red_lines", { redLines: ["bogus"] }, ["ntwrk"], host).ok).toBe(false);
  });
});
