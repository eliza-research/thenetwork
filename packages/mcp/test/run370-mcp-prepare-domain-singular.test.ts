import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-prepare-domain-singular", () => {
  test("mcp-prepare-domain-singular", () => {
    const host = defaultApps().slop;
    const result = checkArgs("prepare_signup", { firstName: "Ana", homeCity: "nyc", domain: "dating" }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.draft?.domains).toEqual(["dating"]);
  });
});
