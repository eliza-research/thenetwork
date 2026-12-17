import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-context-categories-include", () => {
  test("mcp-context-categories-include", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"categories": ["status"]});
    const result = checkArgs("get_context", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.include).toEqual(["status"]);
    expect("categories" in input).toBe(true);
    expect("include" in input).toBe(false);
    expect(checkArgs("my_photos", {"categories": ["status"]}, [host.id], host).ok).toBe(false);
    const bothResult = checkArgs("get_context", {"categories": "bogus_alias_value", "include": ["status"]}, [host.id], host);
    expect(bothResult.ok).toBe(true);
    if (bothResult.ok) expect(bothResult.include).toEqual(["status"]);
  });
});
