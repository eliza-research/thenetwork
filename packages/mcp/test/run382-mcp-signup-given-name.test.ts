import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-signup-given-name", () => {
  test("mcp-signup-given-name", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"given_name": "Ana"});
    const result = checkArgs("prepare_signup", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.draft?.firstName).toBe("Ana");
    expect("given_name" in input).toBe(true);
    expect("firstName" in input).toBe(false);
    expect(checkArgs("my_photos", {"given_name": "Ana"}, [host.id], host).ok).toBe(false);
    const bothResult = checkArgs("prepare_signup", {"given_name": "bogus_alias_value", "firstName": "Ana"}, [host.id], host);
    expect(bothResult.ok).toBe(false);
    expect(checkArgs("prepare_signup", {"given_name": "Bea", "firstName": "Ana"}, [host.id], host).ok).toBe(false);
    expect(checkArgs("prepare_signup", {"given_name": "Ana", "firstName": "Ana"}, [host.id], host).ok).toBe(true);
  });
});
