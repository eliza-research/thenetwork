import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-submit-tag-singular", () => {
  test("mcp-submit-tag-singular", () => {
    const host = defaultApps().slop;
    const result = checkArgs("submit_profile", { about: "I like quiet weekends and long walks.", tag: "hiking" }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.profileExtras?.tags).toEqual(["hiking"]);
  });
});
