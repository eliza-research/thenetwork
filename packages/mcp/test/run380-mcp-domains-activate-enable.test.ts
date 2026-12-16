import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-domains-activate-enable", () => {
  test("mcp-domains-activate-enable", () => {
    const host = defaultApps().ntwrk;
    const input = Object.freeze({"activate": ["friendship"]});
    const result = checkArgs("manage_domains", input, ["ntwrk"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.domains?.enable).toEqual(["friendship"]);
    expect("activate" in input).toBe(true);
    expect("enable" in input).toBe(false);
    expect(checkArgs("my_photos", {"activate": ["friendship"]}, [host.id], host).ok).toBe(false);
    const bothResult = checkArgs("manage_domains", {"activate": "bogus_alias_value", "enable": ["friendship"]}, [host.id], host);
    expect(bothResult.ok).toBe(true);
    if (bothResult.ok) expect(bothResult.domains?.enable).toEqual(["friendship"]);
  });
});
