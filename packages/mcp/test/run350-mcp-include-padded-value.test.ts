import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";

describe("mcp-include-padded-value", () => {
  test("mcp-include-padded-value", () => {
    const host = { id: "ntwrk", name: "ntwrk" } as never;
    const res = checkArgs("get_context", { include: [" status ", "profile"] }, [], host);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.include).toEqual(["status", "profile"]);
    const bad = checkArgs("get_context", { include: ["banana"] }, [], host);
    expect(bad.ok).toBe(false);
  });
});
