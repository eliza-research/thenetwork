import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";

describe("mcp-redlines-padded-tag", () => {
  test("mcp-redlines-padded-tag", () => {
    const host = { id: "ntwrk", name: "ntwrk" } as never;
    const res = checkArgs("set_red_lines", { redLines: [" halal ", "vegan"] }, [], host);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.redLines?.redLines).toEqual(["halal", "vegan"]);
    const bad = checkArgs("set_red_lines", { redLines: ["banana"] }, [], host);
    expect(bad.ok).toBe(false);
  });
});
