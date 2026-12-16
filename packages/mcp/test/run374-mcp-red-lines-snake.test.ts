import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-red-lines-snake", () => {
  test("mcp-red-lines-snake", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"red_lines": ["vegan"]});
    const result = checkArgs("set_red_lines", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.redLines?.redLines).toEqual(["vegan"]);
    expect("red_lines" in input).toBe(true);
    expect("redLines" in input).toBe(false);
  });
});
