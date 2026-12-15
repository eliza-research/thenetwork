import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-remove-tags-single-string", () => {
  test("mcp-remove-tags-single-string", () => {
    const host = defaultApps().slop;
    const result = checkArgs("submit_profile", { about: "I like quiet weekends and long walks.", remove_tags: "hiking" }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.profileExtras?.removeTags).toEqual(["hiking"]);
  });
});
