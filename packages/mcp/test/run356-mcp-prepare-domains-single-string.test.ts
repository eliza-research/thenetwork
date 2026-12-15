import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-prepare-domains-single-string", () => {
  test("mcp-prepare-domains-single-string", () => {
    const host = defaultApps().ntwrk;
    const result = checkArgs("prepare_signup", { firstName: "Sam", domains: "dating" }, ["ntwrk"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.draft?.domains).toEqual(["dating"]);
  });
});
