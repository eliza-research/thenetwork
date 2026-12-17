import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-availability-comment-notes", () => {
  test("mcp-availability-comment-notes", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"days": ["monday"], "comment": "weekends best"});
    const result = checkArgs("set_availability", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.availability?.notes).toBe("weekends best");
    expect("comment" in input).toBe(true);
    expect("notes" in input).toBe(false);
    expect(checkArgs("my_photos", {"comment": "weekends best"}, [host.id], host).ok).toBe(false);
    const bothResult = checkArgs("set_availability", {"days": ["monday"], "comment": "bogus_alias_value", "notes": "weekends best"}, [host.id], host);
    expect(bothResult.ok).toBe(true);
    if (bothResult.ok) expect(bothResult.availability?.notes).toBe("weekends best");
  });
});
