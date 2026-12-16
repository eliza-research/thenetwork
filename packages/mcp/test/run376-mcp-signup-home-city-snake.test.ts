import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-signup-home-city-snake", () => {
  test("mcp-signup-home-city-snake", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"firstName": "Ana", "home_city": "nyc"});
    const result = checkArgs("prepare_signup", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.draft?.homeCity).toBe("nyc");
    expect("home_city" in input).toBe(true);
    expect("homeCity" in input).toBe(false);
    const both = checkArgs("prepare_signup", { "firstName": "Ana", "homeCity": "nyc", "home_city": "bogus_value" }, ["slop"], host);
    expect(both.ok).toBe(true);
    if (both.ok) expect(both.draft?.homeCity).toBe("nyc");
    expect(checkArgs("get_updates", { "home_city": "nyc" }, ["slop"], host).ok).toBe(false);
  });
});
