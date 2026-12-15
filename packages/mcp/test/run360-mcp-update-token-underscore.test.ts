import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-update-token-underscore", () => {
  test("mcp-update-token-underscore", () => {
    const host = defaultApps().slop;
    const result = checkArgs("get_context", { update_token: "T_7F3K9Q" }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.token).toBe("T-7F3K9Q");
  });
});
