import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-domains-turn-on-enable", () => {
  test("mcp-domains-turn-on-enable", () => {
    const host = defaultApps().ntwrk;
    const input = Object.freeze({"turn_on": ["friendship"]});
    const result = checkArgs("manage_domains", input, ["ntwrk"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.domains?.enable).toEqual(["friendship"]);
    expect("turn_on" in input).toBe(true);
    expect("enable" in input).toBe(false);
    expect(checkArgs("my_photos", {"turn_on": ["friendship"]}, [host.id], host).ok).toBe(false);
    const bothResult = checkArgs("manage_domains", {"turn_on": "bogus_alias_value", "enable": ["friendship"]}, [host.id], host);
    expect(bothResult.ok).toBe(false);
    expect(checkArgs("manage_domains", {"enable": ["friendship"], "turn_on": ["dating"]}, [host.id], host).ok).toBe(false);
    const sameResult = checkArgs("manage_domains", {"enable": ["friendship"], "turn_on": ["friendship"]}, [host.id], host);
    expect(sameResult.ok).toBe(true);
    if (sameResult.ok) expect(sameResult.domains?.enable).toEqual(["friendship"]);
  });
});
