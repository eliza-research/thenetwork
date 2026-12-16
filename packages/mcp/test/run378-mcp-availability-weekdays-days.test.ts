import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-availability-weekdays-days", () => {
  test("mcp-availability-weekdays-days", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"weekdays": ["monday", "tuesday"]});
    const result = checkArgs("set_availability", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.availability?.days).toEqual(["monday", "tuesday"]);
    expect("weekdays" in input).toBe(true);
    expect("days" in input).toBe(false);
    expect(checkArgs("my_photos", {"weekdays": ["monday", "tuesday"]}, [host.id], host).ok).toBe(false);
    const bothResult = checkArgs("set_availability", {"weekdays": "bogus_alias_value", "days": ["monday", "tuesday"]}, [host.id], host);
    expect(bothResult.ok).toBe(true);
    if (bothResult.ok) expect(bothResult.availability?.days).toEqual(["monday", "tuesday"]);
  });
});
