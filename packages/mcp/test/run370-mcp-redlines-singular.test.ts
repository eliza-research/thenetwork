import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-redlines-singular", () => {
  test("mcp-redlines-singular", () => {
    const host = defaultApps().slop;
    const result = checkArgs("set_red_lines", { redLine: "halal" }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.redLines?.redLines).toEqual(["halal"]);
  });
});
