import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-profile-remove-tags-camel", () => {
  test("mcp-profile-remove-tags-camel", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"about": "I like quiet weekends and long walks.", "removeTags": ["loud"]});
    const result = checkArgs("submit_profile", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.profileExtras?.removeTags).toEqual(["loud"]);
    expect("removeTags" in input).toBe(true);
    expect("remove_tags" in input).toBe(false);
  });
});
