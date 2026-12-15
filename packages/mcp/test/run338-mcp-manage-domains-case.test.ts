import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts";
import { checkArgs } from "../src/tools.ts";

describe("mcp-manage-domains-case", () => {
  test("mcp-manage-domains-case", () => {
    const host = defaultApps().ntwrk;
    const result = checkArgs("manage_domains", { enable: [" Dating "] }, ["ntwrk"], host);
    expect(result.ok).toBe(true); if (result.ok) expect(result.domains?.enable).toEqual(["dating"]);
    expect(checkArgs("manage_domains", { enable: ["bogus"] }, ["ntwrk"], host).ok).toBe(false);
  });
});
