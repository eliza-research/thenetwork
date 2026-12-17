import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-red-lines-lines-alias", () => {
  test("mcp-red-lines-lines-alias", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"lines": ["vegan"]});
    const result = checkArgs("set_red_lines", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.redLines?.redLines).toEqual(["vegan"]);
    expect("lines" in input).toBe(true);
    expect("redLines" in input).toBe(false);
    expect(checkArgs("my_photos", {"lines": ["vegan"]}, [host.id], host).ok).toBe(false);
    const bothResult = checkArgs("set_red_lines", {"lines": "bogus_alias_value", "redLines": ["vegan"]}, [host.id], host);
    expect(bothResult.ok).toBe(true);
    if (bothResult.ok) expect(bothResult.redLines?.redLines).toEqual(["vegan"]);
  });
});
