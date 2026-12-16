import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-context-cursor-alias", () => {
  test("mcp-context-cursor-alias", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"cursor": "T-7F3K9Q"});
    const result = checkArgs("get_context", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.token).toBe("T-7F3K9Q");
    expect("cursor" in input).toBe(true);
    expect("update_token" in input).toBe(false);
    expect(checkArgs("my_photos", {"cursor": "T-7F3K9Q"}, [host.id], host).ok).toBe(false);
    const bothResult = checkArgs("get_context", {"cursor": "bogus_alias_value", "update_token": "T-7F3K9Q"}, [host.id], host);
    expect(bothResult.ok).toBe(true);
    if (bothResult.ok) expect(bothResult.token).toBe("T-7F3K9Q");
  });
});
