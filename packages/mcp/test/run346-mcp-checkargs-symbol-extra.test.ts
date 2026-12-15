import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts"; import { checkArgs } from "../src/tools.ts";

describe("mcp-checkargs-symbol-extra", () => {
  test("mcp-checkargs-symbol-extra", () => {
    const host = defaultApps().ntwrk;
    expect(checkArgs("app_info", { [Symbol("phone")]: "5551234567" }, [], host).ok).toBe(false);
    expect(checkArgs("app_info", {}, [], host).ok).toBe(true);
  });
});
