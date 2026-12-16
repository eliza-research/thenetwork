import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-red-lines-boundaries", () => {
  test("mcp-red-lines-boundaries", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"boundaries": ["vegan"]});
    const result = checkArgs("set_red_lines", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.redLines?.redLines).toEqual(["vegan"]);
    expect("boundaries" in input).toBe(true);
    expect("redLines" in input).toBe(false);
    expect(checkArgs("my_photos", {"boundaries": ["vegan"]}, [host.id], host).ok).toBe(false);
    const bothResult = checkArgs("set_red_lines", {"boundaries": "bogus_alias_value", "redLines": ["vegan"]}, [host.id], host);
    expect(bothResult.ok).toBe(true);
    if (bothResult.ok) expect(bothResult.redLines?.redLines).toEqual(["vegan"]);
    expect(checkArgs("set_red_lines", {"boundaries": ["vegan"], "redLines": ["halal"]}, [host.id], host).ok).toBe(false);
    const sameResult = checkArgs("set_red_lines", {"boundaries": ["vegan"], "redLines": ["vegan"]}, [host.id], host);
    expect(sameResult.ok).toBe(true);
    if (sameResult.ok) expect(sameResult.redLines?.redLines).toEqual(["vegan"]);
  });
});
