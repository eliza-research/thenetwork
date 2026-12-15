import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts";
import { checkArgs } from "../src/tools.ts";

describe("mcp-prepare-domains-case", () => {
  test("mcp-prepare-domains-case", () => {
    const host = defaultApps().ntwrk;
    const result = checkArgs("prepare_signup", { firstName: "Ana", domains: [" Dating ", "dating"] }, ["ntwrk"], host);
    expect(result.ok).toBe(true); if (result.ok) expect(result.draft?.domains).toEqual(["dating"]);
    expect(checkArgs("prepare_signup", { firstName: "Ana", domains: ["bogus"] }, ["ntwrk"], host).ok).toBe(false);
  });
});
