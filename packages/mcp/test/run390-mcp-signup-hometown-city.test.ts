import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-signup-hometown-city", () => {
  test("mcp-signup-hometown-city", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"firstName": "Ana", "hometown": "nyc"});
    const result = checkArgs("prepare_signup", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.draft?.homeCity).toBe("nyc");
    expect("hometown" in input).toBe(true);
    expect("homeCity" in input).toBe(false);
    expect(checkArgs("my_photos", {"hometown": "nyc"}, [host.id], host).ok).toBe(false);
    const bothResult = checkArgs("prepare_signup", {"firstName": "Ana", "hometown": "bogus_alias_value", "homeCity": "nyc"}, [host.id], host);
    expect(bothResult.ok).toBe(true);
    if (bothResult.ok) expect(bothResult.draft?.homeCity).toBe("nyc");
  });
});
