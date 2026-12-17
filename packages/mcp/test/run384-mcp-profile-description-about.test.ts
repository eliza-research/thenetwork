import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-profile-description-about", () => {
  test("mcp-profile-description-about", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"description": "I like quiet weekends and long walks."});
    const result = checkArgs("submit_profile", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.about).toBe("I like quiet weekends and long walks.");
    expect("description" in input).toBe(true);
    expect("about" in input).toBe(false);
    expect(checkArgs("my_photos", {"description": "I like quiet weekends and long walks."}, [host.id], host).ok).toBe(false);
    const bothResult = checkArgs("submit_profile", {"description": "bogus_alias_value", "about": "I like quiet weekends and long walks."}, [host.id], host);
    expect(bothResult.ok).toBe(true);
    if (bothResult.ok) expect(bothResult.about).toBe("I like quiet weekends and long walks.");
  });
});
