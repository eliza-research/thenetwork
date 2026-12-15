import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts";
import { checkArgs } from "../src/tools.ts";

describe("mcp-availability-timezone-offset", () => {
  test("mcp-availability-timezone-offset", () => {
    const host = defaultApps().ntwrk;
    expect(checkArgs("set_availability", { days: ["monday"], timezone: "+05" }, ["ntwrk"], host).ok).toBe(false);
    expect(checkArgs("set_availability", { days: ["monday"], timezone: "America/New_York" }, ["ntwrk"], host).ok).toBe(true);
  });
});
