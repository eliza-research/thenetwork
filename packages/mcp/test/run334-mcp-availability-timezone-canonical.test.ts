import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts";
import { checkArgs } from "../src/tools.ts";

describe("mcp-availability-timezone-canonical", () => {
  test("mcp-availability-timezone-canonical", () => {
    const host = defaultApps().ntwrk;
    const res = checkArgs("set_availability", { days: ["monday"], timezone: "america/new_york" }, ["ntwrk"], host);
    expect(res.ok).toBe(true); if (res.ok) expect(res.availability?.timezone).toBe("America/New_York");
    const bad = checkArgs("set_availability", { days: ["monday"], timezone: "Not/AZone" }, ["ntwrk"], host); expect(bad.ok).toBe(false);
  });
});
