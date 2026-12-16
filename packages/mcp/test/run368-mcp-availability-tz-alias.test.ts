import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-availability-tz-alias", () => {
  test("mcp-availability-tz-alias", () => {
    const host = defaultApps().slop;
    const result = checkArgs("set_availability", { days: ["monday"], tz: "America/New_York" }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.availability?.timezone).toBe("America/New_York");
  });
});
