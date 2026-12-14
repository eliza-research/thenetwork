import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts"; import { checkArgs } from "../src/tools.ts";

describe("mcp-tools-availability-duplicate-windows", () => {
  test("mcp-tools-availability-duplicate-windows", () => {
    const host = defaultApps().ntwrk; const res = checkArgs("set_availability", { windows: ["weekday evenings", "Weekday Evenings", "saturday mornings"] }, ["ntwrk"], host); expect(res.ok && res.availability?.windows).toEqual(["weekday evenings", "saturday mornings"]);
    const one = checkArgs("set_availability", { windows: ["weekday evenings"] }, ["ntwrk"], host); expect(one.ok && one.availability?.windows).toEqual(["weekday evenings"]);
  });
});
