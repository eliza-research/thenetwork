import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-context-includes-alias", () => {
  test("mcp-context-includes-alias", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"includes": ["status"]});
    const result = checkArgs("get_context", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.include).toEqual(["status"]);
    expect("includes" in input).toBe(true);
    expect("include" in input).toBe(false);
  });
});
