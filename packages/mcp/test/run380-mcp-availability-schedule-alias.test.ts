import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-availability-schedule-alias", () => {
  test("mcp-availability-schedule-alias", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"schedule": ["monday", "tuesday"]});
    const result = checkArgs("set_availability", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.availability?.days).toEqual(["monday", "tuesday"]);
    expect("schedule" in input).toBe(true);
    expect("days" in input).toBe(false);
    expect(checkArgs("my_photos", {"schedule": ["monday", "tuesday"]}, [host.id], host).ok).toBe(false);
    const bothResult = checkArgs("set_availability", {"schedule": "bogus_alias_value", "days": ["monday", "tuesday"]}, [host.id], host);
    expect(bothResult.ok).toBe(true);
    if (bothResult.ok) expect(bothResult.availability?.days).toEqual(["monday", "tuesday"]);
  });
});
