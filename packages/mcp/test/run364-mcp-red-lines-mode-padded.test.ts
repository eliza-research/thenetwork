import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-red-lines-mode-padded", () => {
  test("mcp-red-lines-mode-padded", () => {
    const host = defaultApps().slop;
    const result = checkArgs("set_red_lines", { redLines: ["vegan"], mode: " merge " }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.redLines?.mode).toBe("merge");
  });
});
