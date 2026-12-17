import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-domains-enabled-enable", () => {
  test("mcp-domains-enabled-enable", () => {
    const host = defaultApps().ntwrk;
    const input = Object.freeze({"enabled": ["friendship"]});
    const result = checkArgs("manage_domains", input, ["ntwrk"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.domains?.enable).toEqual(["friendship"]);
    expect("enabled" in input).toBe(true);
    expect("enable" in input).toBe(false);
    expect(checkArgs("my_photos", {"enabled": ["friendship"]}, [host.id], host).ok).toBe(false);
    const bothResult = checkArgs("manage_domains", {"enabled": "bogus_alias_value", "enable": ["friendship"]}, [host.id], host);
    expect(bothResult.ok).toBe(true);
    if (bothResult.ok) expect(bothResult.domains?.enable).toEqual(["friendship"]);
  });
});
