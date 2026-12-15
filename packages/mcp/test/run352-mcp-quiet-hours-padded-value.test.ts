import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-quiet-hours-padded-value", () => {
  test("mcp-quiet-hours-padded-value", () => {
    const host = defaultApps().ntwrk;
    const result = checkArgs("set_availability", { quietHours: { start: " 21:00 ", end: " 9:00 " } }, ["ntwrk"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.availability?.quietHours).toEqual({ start: "21:00", end: "09:00" });
    expect(checkArgs("set_availability", { quietHours: { start: "25:00", end: "09:00" } }, ["ntwrk"], host).ok).toBe(false);
  });
});
