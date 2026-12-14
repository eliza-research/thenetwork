import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts"; import { checkArgs } from "../src/tools.ts";

describe("mcp-tools-tag-case-overlap", () => {
  test("mcp-tools-tag-case-overlap", () => {
    const host = defaultApps().ntwrk; expect(checkArgs("submit_profile", { about: "I like long walks and quiet mornings.", tags: ["Vegan"], remove_tags: ["vegan"] }, ["ntwrk"], host).ok).toBe(false);
    expect(checkArgs("submit_profile", { about: "I like long walks and quiet mornings.", tags: ["Vegan"], remove_tags: ["smoker"] }, ["ntwrk"], host).ok).toBe(true);
  });
});
