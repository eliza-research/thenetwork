import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-red-lines-hyphen", () => {
  test("mcp-red-lines-hyphen", () => {
    const host = defaultApps().slop;
    const result = checkArgs("set_red_lines", { redLines: ["strict-sober", "gluten-free"] }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.redLines?.redLines).toEqual(["strict_sober", "gluten_free"]);
  });
});
