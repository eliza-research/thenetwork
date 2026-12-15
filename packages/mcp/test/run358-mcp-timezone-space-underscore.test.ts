import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-timezone-space-underscore", () => {
  test("mcp-timezone-space-underscore", () => {
    const host = defaultApps().slop;
    const result = checkArgs("set_availability", { days: ["monday"], timezone: "America/New York" }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.availability?.timezone).toBe("America/New_York");
  });
});
