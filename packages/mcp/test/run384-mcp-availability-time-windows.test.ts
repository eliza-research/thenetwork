import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-availability-time-windows", () => {
  test("mcp-availability-time-windows", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"days": ["monday"], "time_windows": ["evenings"]});
    const result = checkArgs("set_availability", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.availability?.windows).toEqual(["evenings"]);
    expect("time_windows" in input).toBe(true);
    expect("windows" in input).toBe(false);
    expect(checkArgs("my_photos", {"time_windows": ["evenings"]}, [host.id], host).ok).toBe(false);
    const bothResult = checkArgs("set_availability", {"days": ["monday"], "time_windows": "bogus_alias_value", "windows": ["evenings"]}, [host.id], host);
    expect(bothResult.ok).toBe(true);
    if (bothResult.ok) expect(bothResult.availability?.windows).toEqual(["evenings"]);
  });
});
