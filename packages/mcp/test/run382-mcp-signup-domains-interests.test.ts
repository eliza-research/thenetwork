import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-signup-domains-interests", () => {
  test("mcp-signup-domains-interests", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"firstName": "Ana", "interests": ["friendship"]});
    const result = checkArgs("prepare_signup", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.draft?.domains).toEqual(["friendship"]);
    expect("interests" in input).toBe(true);
    expect("domains" in input).toBe(false);
    expect(checkArgs("my_photos", {"interests": ["friendship"]}, [host.id], host).ok).toBe(false);
    const bothResult = checkArgs("prepare_signup", {"firstName": "Ana", "interests": "bogus_alias_value", "domains": ["friendship"]}, [host.id], host);
    expect(bothResult.ok).toBe(false);
    expect(checkArgs("prepare_signup", {"firstName": "Ana", "interests": ["dating"], "domains": ["friendship"]}, [host.id], host).ok).toBe(false);
    expect(checkArgs("prepare_signup", {"firstName": "Ana", "interests": ["friendship"], "domains": ["friendship"]}, [host.id], host).ok).toBe(true);
  });
});
