import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-red-lines-merge-mode", () => {
  test("mcp-red-lines-merge-mode", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"redLines": ["vegan"], "merge_mode": "replace"});
    const result = checkArgs("set_red_lines", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.redLines?.mode).toBe("replace");
    expect("merge_mode" in input).toBe(true);
    expect("mode" in input).toBe(false);
    expect(checkArgs("my_photos", {"merge_mode": "replace"}, [host.id], host).ok).toBe(false);
    const bothResult = checkArgs("set_red_lines", {"redLines": ["vegan"], "merge_mode": "bogus_alias_value", "mode": "replace"}, [host.id], host);
    expect(bothResult.ok).toBe(true);
    if (bothResult.ok) expect(bothResult.redLines?.mode).toBe("replace");
  });
});
