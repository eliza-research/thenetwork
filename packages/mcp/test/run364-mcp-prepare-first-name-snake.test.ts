import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-prepare-first-name-snake", () => {
  test("mcp-prepare-first-name-snake", () => {
    const host = defaultApps().slop;
    const result = checkArgs("prepare_signup", { first_name: "Ana", homeCity: "nyc" }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.draft?.firstName).toBe("Ana");
  });
});
