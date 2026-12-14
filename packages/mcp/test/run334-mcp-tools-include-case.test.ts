import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts";
import { checkArgs } from "../src/tools.ts";

describe("mcp-tools-include-case", () => {
  test("mcp-tools-include-case", () => {
    const host = defaultApps().ntwrk;
    const res = checkArgs("get_context", { include: ["Status", " PROFILE "] }, ["ntwrk"], host);
    expect(res.ok).toBe(true); if (res.ok) expect(res.include).toEqual(["status", "profile"]);
    expect(checkArgs("get_context", { include: ["bogus"] }, ["ntwrk"], host).ok).toBe(false);
  });
});
