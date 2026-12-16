import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-quiet-hours-from-to", () => {
  test("mcp-quiet-hours-from-to", () => {
    const host = defaultApps().slop;
    const result = checkArgs("set_availability", { quietHours: { from: "21:00", to: "09:00" } }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.availability?.quietHours).toEqual({ start: "21:00", end: "09:00" });
  });
});
