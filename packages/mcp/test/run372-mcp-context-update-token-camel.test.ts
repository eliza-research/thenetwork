import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-context-update-token-camel", () => {
  test("mcp-context-update-token-camel", () => {
    const host = defaultApps().slop;
    const result = checkArgs("get_context", { include: ["status"], updateToken: "T-7F3K9Q" }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.token).toBe("T-7F3K9Q");
  });
});
