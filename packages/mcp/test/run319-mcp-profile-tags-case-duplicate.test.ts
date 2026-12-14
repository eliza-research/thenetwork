import { describe, expect, test } from "vitest";
import { checkArgs, } from "../src/tools.ts";

describe("mcp-profile-tags-case-duplicate", () => {
  test("mcp-profile-tags-case-duplicate", () => {
    const host = { id: "ntwrk", name: "The Network" } as never;
    const res = checkArgs("submit_profile", { about: "I like climbing and cooking with friends.", tags: ["Music", "music", " MUSIC "] }, ["ntwrk"], host);
    expect(res.ok && res.profileExtras?.tags).toEqual(["Music"]);
  });
});
