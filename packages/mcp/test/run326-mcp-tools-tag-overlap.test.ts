import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";

describe("mcp-tools-tag-overlap", () => {
  test("mcp-tools-tag-overlap", () => {
    const host = { id: "ntwrk", name: "Network" } as never; const res = checkArgs("submit_profile", { about: "I like long walks and good coffee.", tags: ["Hiking"], remove_tags: ["hiking"] }, [], host); expect(res.ok).toBe(false);
    const host2 = { id: "ntwrk", name: "Network" } as never; const res2 = checkArgs("submit_profile", { about: "I like long walks and good coffee.", tags: ["hiking"], remove_tags: ["skiing"] }, [], host2); expect(res2.ok).toBe(true);
  });
});
