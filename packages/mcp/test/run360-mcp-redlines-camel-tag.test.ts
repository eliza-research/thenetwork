import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-redlines-camel-tag", () => {
  test("mcp-redlines-camel-tag", () => {
    const host = defaultApps().slop;
    const result = checkArgs("set_red_lines", { redLines: ["glutenFree", "strictSober"] }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.redLines?.redLines).toEqual(["gluten_free", "strict_sober"]);
  });
});
