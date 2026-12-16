import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-red-lines-snake-key", () => {
  test("mcp-red-lines-snake-key", () => {
    const host = defaultApps().slop;
    const result = checkArgs("set_red_lines", { red_lines: ["vegan", "halal"] }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.redLines?.redLines).toEqual(["vegan", "halal"]);
  });
});
