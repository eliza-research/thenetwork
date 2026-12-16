import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-submit-remove-tags-camel", () => {
  test("mcp-submit-remove-tags-camel", () => {
    const host = defaultApps().slop;
    const result = checkArgs("submit_profile", { about: "I like quiet weekends and long walks.", removeTags: ["loud"] }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.profileExtras?.removeTags).toEqual(["loud"]);
  });
});
