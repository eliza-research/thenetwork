import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-red-lines-spaces", () => {
  test("mcp-red-lines-spaces", () => {
    const host = defaultApps().slop;
    const result = checkArgs("set_red_lines", { redLines: ["gluten free", "strict sober"] }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.redLines?.redLines).toEqual(["gluten_free", "strict_sober"]);
  });
});
