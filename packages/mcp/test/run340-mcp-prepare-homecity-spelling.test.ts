import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts";
import { checkArgs } from "../src/tools.ts";

describe("mcp-prepare-homecity-spelling", () => {
  test("mcp-prepare-homecity-spelling", () => {
    const host = defaultApps().ntwrk;
    const result = checkArgs("prepare_signup", { firstName: "Ana", homeCity: "New York" }, ["ntwrk"], host);
    expect(result.ok).toBe(true); if (result.ok) expect(result.draft?.homeCity).toBe("nyc");
    expect(checkArgs("prepare_signup", { firstName: "Ana", homeCity: "Boston" }, ["ntwrk"], host).ok).toBe(false);
  });
});
