import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-signup-city-alias", () => {
  test("mcp-signup-city-alias", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"firstName": "Ana", "city": "nyc"});
    const result = checkArgs("prepare_signup", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.draft?.homeCity).toBe("nyc");
    expect("city" in input).toBe(true);
    expect("homeCity" in input).toBe(false);
    expect(checkArgs("my_photos", {"city": "nyc"}, [host.id], host).ok).toBe(false);
    const bothResult = checkArgs("prepare_signup", {"firstName": "Ana", "city": "bogus_alias_value", "homeCity": "nyc"}, [host.id], host);
    expect(bothResult.ok).toBe(false);
    expect(checkArgs("prepare_signup", {"firstName": "Ana", "city": "la", "homeCity": "nyc"}, [host.id], host).ok).toBe(false);
    expect(checkArgs("prepare_signup", {"firstName": "Ana", "city": "nyc", "homeCity": "nyc"}, [host.id], host).ok).toBe(true);
  });
});
