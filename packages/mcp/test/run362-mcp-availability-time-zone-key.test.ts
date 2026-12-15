import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-availability-time-zone-key", () => {
  test("mcp-availability-time-zone-key", () => {
    const host = defaultApps().slop;
    const result = checkArgs("set_availability", { days: ["monday"], time_zone: "America/New_York" }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.availability?.timezone).toBe("America/New_York");
  });
});
