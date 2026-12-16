import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-signup-first-name-snake", () => {
  test("mcp-signup-first-name-snake", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"first_name": "Ana"});
    const result = checkArgs("prepare_signup", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.draft?.firstName).toBe("Ana");
    expect("first_name" in input).toBe(true);
    expect("firstName" in input).toBe(false);
    const both = checkArgs("prepare_signup", { "firstName": "Ana", "first_name": "Bob" }, ["slop"], host);
    expect(both.ok).toBe(true);
    if (both.ok) expect(both.draft?.firstName).toBe("Ana");
    expect(checkArgs("get_updates", { "first_name": "Ana" }, ["slop"], host).ok).toBe(false);
  });
});
