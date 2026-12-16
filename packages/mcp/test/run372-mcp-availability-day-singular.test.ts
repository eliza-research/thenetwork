import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-availability-day-singular", () => {
  test("mcp-availability-day-singular", () => {
    const host = defaultApps().slop;
    const result = checkArgs("set_availability", { day: "monday", windows: ["evenings"] }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.availability?.days).toEqual(["monday"]);
  });
});
