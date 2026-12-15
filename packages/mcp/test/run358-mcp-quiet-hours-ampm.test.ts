import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-quiet-hours-ampm", () => {
  test("mcp-quiet-hours-ampm", () => {
    const host = defaultApps().slop;
    const result = checkArgs("set_availability", { quietHours: { start: "9:00 PM", end: "7:00 AM" } }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.availability?.quietHours).toEqual({ start: "21:00", end: "07:00" });
  });
});
