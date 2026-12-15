import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-redlines-single-string", () => {
  test("mcp-redlines-single-string", () => {
    const host = defaultApps().ntwrk;
    const result = checkArgs("set_red_lines", { redLines: "halal" }, ["ntwrk"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.redLines?.redLines).toEqual(["halal"]);
    expect(checkArgs("set_red_lines", { redLines: "gambling" }, ["ntwrk"], host).ok).toBe(false);
  });
});
