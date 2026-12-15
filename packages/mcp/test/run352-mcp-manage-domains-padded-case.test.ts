import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-manage-domains-padded-case", () => {
  test("mcp-manage-domains-padded-case", () => {
    const host = defaultApps().ntwrk;
    const result = checkArgs("manage_domains", { enable: [" Dating "] }, ["ntwrk"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.domains?.enable).toEqual(["dating"]);
    expect(checkArgs("manage_domains", { enable: ["gambling"] }, ["ntwrk"], host).ok).toBe(false);
  });
});
