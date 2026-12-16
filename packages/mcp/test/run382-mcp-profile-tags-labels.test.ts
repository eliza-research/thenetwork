import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-profile-tags-labels", () => {
  test("mcp-profile-tags-labels", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"about": "I like quiet weekends and long walks.", "labels": ["hiking", "chess"]});
    const result = checkArgs("submit_profile", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.profileExtras?.tags).toEqual(["hiking", "chess"]);
    expect("labels" in input).toBe(true);
    expect("tags" in input).toBe(false);
    expect(checkArgs("my_photos", {"labels": ["hiking", "chess"]}, [host.id], host).ok).toBe(false);
    const bothResult = checkArgs("submit_profile", {"about": "I like quiet weekends and long walks.", "labels": "bogus_alias_value", "tags": ["hiking", "chess"]}, [host.id], host);
    expect(bothResult.ok).toBe(false);
    expect(checkArgs("submit_profile", {"about": "I like quiet weekends and long walks.", "labels": ["chess"], "tags": ["hiking"]}, [host.id], host).ok).toBe(false);
    expect(checkArgs("submit_profile", {"about": "I like quiet weekends and long walks.", "labels": ["hiking"], "tags": ["hiking"]}, [host.id], host).ok).toBe(true);
  });
});
