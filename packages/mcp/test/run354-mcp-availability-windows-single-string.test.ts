import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-availability-windows-single-string", () => {
  test("mcp-availability-windows-single-string", () => {
    const host = defaultApps().ntwrk;
    const result = checkArgs("set_availability", { windows: "weekday evenings" }, ["ntwrk"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.availability?.windows).toEqual(["weekday evenings"]);
  });
});
