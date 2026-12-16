import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-profile-interests-tags", () => {
  test("mcp-profile-interests-tags", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"about": "I like quiet weekends and long walks.", "interests": ["hiking", "chess"]});
    const result = checkArgs("submit_profile", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.profileExtras?.tags).toEqual(["hiking", "chess"]);
    expect("interests" in input).toBe(true);
    expect("tags" in input).toBe(false);
    expect(checkArgs("my_photos", {"interests": ["hiking", "chess"]}, [host.id], host).ok).toBe(false);
    const bothResult = checkArgs("submit_profile", {"about": "I like quiet weekends and long walks.", "interests": "bogus_alias_value", "tags": ["hiking", "chess"]}, [host.id], host);
    expect(bothResult.ok).toBe(true);
    if (bothResult.ok) expect(bothResult.profileExtras?.tags).toEqual(["hiking", "chess"]);
  });
});
