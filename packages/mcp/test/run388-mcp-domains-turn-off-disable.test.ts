import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-domains-turn-off-disable", () => {
  test("mcp-domains-turn-off-disable", () => {
    const host = defaultApps().ntwrk;
    const input = Object.freeze({"turn_off": ["friendship"]});
    const result = checkArgs("manage_domains", input, ["ntwrk"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.domains?.disable).toEqual(["friendship"]);
    expect("turn_off" in input).toBe(true);
    expect("disable" in input).toBe(false);
    expect(checkArgs("my_photos", {"turn_off": ["friendship"]}, [host.id], host).ok).toBe(false);
    const bothResult = checkArgs("manage_domains", {"turn_off": "bogus_alias_value", "disable": ["friendship"]}, [host.id], host);
    expect(bothResult.ok).toBe(true);
    if (bothResult.ok) expect(bothResult.domains?.disable).toEqual(["friendship"]);
  });
});
