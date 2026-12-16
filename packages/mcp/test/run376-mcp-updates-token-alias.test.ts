import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-updates-token-alias", () => {
  test("mcp-updates-token-alias", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"token": "T-7F3K9Q"});
    const result = checkArgs("get_updates", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.token).toBe("T-7F3K9Q");
    expect("token" in input).toBe(true);
    expect("update_token" in input).toBe(false);
    const both = checkArgs("get_updates", { "update_token": "T-CANON", "token": "T-ALIAS" }, ["slop"], host);
    expect(both.ok).toBe(true);
    if (both.ok) expect(both.token).toBe("T-CANON");
    expect(checkArgs("get_context", { "token": "T-ALIAS" }, ["slop"], host).ok).toBe(false);
  });
});
