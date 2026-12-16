import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-signup-name-alias", () => {
  test("mcp-signup-name-alias", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"name": "Ana"});
    const result = checkArgs("prepare_signup", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.draft?.firstName).toBe("Ana");
    expect("name" in input).toBe(true);
    expect("firstName" in input).toBe(false);
    expect(checkArgs("my_photos", {"name": "Ana"}, [host.id], host).ok).toBe(false);
    const bothResult = checkArgs("prepare_signup", {"name": "bogus_alias_value", "firstName": "Ana"}, [host.id], host);
    expect(bothResult.ok).toBe(true);
    if (bothResult.ok) expect(bothResult.draft?.firstName).toBe("Ana");
  });
});
