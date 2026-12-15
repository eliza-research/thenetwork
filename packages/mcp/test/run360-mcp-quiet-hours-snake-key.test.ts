import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-quiet-hours-snake-key", () => {
  test("mcp-quiet-hours-snake-key", () => {
    const host = defaultApps().slop;
    const result = checkArgs("set_availability", { quiet_hours: { start: "21:00", end: "07:00" } }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.availability?.quietHours).toEqual({ start: "21:00", end: "07:00" });
  });
});
