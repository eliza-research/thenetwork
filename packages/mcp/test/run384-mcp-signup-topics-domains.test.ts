import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-signup-topics-domains", () => {
  test("mcp-signup-topics-domains", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"firstName": "Ana", "topics": ["friendship"]});
    const result = checkArgs("prepare_signup", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.draft?.domains).toEqual(["friendship"]);
    expect("topics" in input).toBe(true);
    expect("domains" in input).toBe(false);
    expect(checkArgs("my_photos", {"topics": ["friendship"]}, [host.id], host).ok).toBe(false);
    const bothResult = checkArgs("prepare_signup", {"firstName": "Ana", "topics": "bogus_alias_value", "domains": ["friendship"]}, [host.id], host);
    expect(bothResult.ok).toBe(true);
    if (bothResult.ok) expect(bothResult.draft?.domains).toEqual(["friendship"]);
  });
});
