import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-availability-times-windows", () => {
  test("mcp-availability-times-windows", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"days": ["monday"], "times": ["evenings"]});
    const result = checkArgs("set_availability", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.availability?.windows).toEqual(["evenings"]);
    expect("times" in input).toBe(true);
    expect("windows" in input).toBe(false);
    expect(checkArgs("my_photos", {"times": ["evenings"]}, [host.id], host).ok).toBe(false);
    const bothResult = checkArgs("set_availability", {"days": ["monday"], "times": "bogus_alias_value", "windows": ["evenings"]}, [host.id], host);
    expect(bothResult.ok).toBe(false);
    expect(checkArgs("set_availability", {"days": ["monday"], "times": ["mornings"], "windows": ["evenings"]}, [host.id], host).ok).toBe(false);
    expect(checkArgs("set_availability", {"days": ["monday"], "times": ["evenings"], "windows": ["evenings"]}, [host.id], host).ok).toBe(true);
  });
});
