import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-domains-remove-disable", () => {
  test("mcp-domains-remove-disable", () => {
    const host = defaultApps().ntwrk;
    const input = Object.freeze({"remove": ["friendship"]});
    const result = checkArgs("manage_domains", input, ["ntwrk"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.domains?.disable).toEqual(["friendship"]);
    expect("remove" in input).toBe(true);
    expect("disable" in input).toBe(false);
    expect(checkArgs("my_photos", {"remove": ["friendship"]}, [host.id], host).ok).toBe(false);
    const bothResult = checkArgs("manage_domains", {"remove": "bogus_alias_value", "disable": ["friendship"]}, [host.id], host);
    expect(bothResult.ok).toBe(true);
    if (bothResult.ok) expect(bothResult.domains?.disable).toEqual(["friendship"]);
  });
});
