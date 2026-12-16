import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-prepare-city-alias", () => {
  test("mcp-prepare-city-alias", () => {
    const host = defaultApps().slop;
    const result = checkArgs("prepare_signup", { firstName: "Ana", city: "nyc" }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.draft?.homeCity).toBe("nyc");
  });
});
