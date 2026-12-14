import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts";
import { checkArgs } from "../src/tools.ts";

describe("mcp-tools-app-case", () => {
  test("mcp-tools-app-case", () => {
    const host = defaultApps().ntwrk;
    expect(checkArgs("app_info", { app: "SLOP" }, ["ntwrk", "slop"], host)).toMatchObject({ ok: true, app: "slop" });
    expect(checkArgs("app_info", { app: "bogus" }, ["ntwrk", "slop"], host).ok).toBe(false);
  });
});
