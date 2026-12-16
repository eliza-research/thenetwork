import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-availability-quiet-hours-snake", () => {
  test("mcp-availability-quiet-hours-snake", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"days": ["monday"], "quiet_hours": {"start": "22:00", "end": "07:00"}});
    const result = checkArgs("set_availability", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.availability?.quietHours).toEqual({"start": "22:00", "end": "07:00"});
    expect("quiet_hours" in input).toBe(true);
    expect("quietHours" in input).toBe(false);
  });
});
