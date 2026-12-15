import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";

describe("mcp-context-include-duplicates", () => {
  test("mcp-context-include-duplicates", () => {
    const host = { id: "ntwrk", name: "Network" } as never;
    const ok = checkArgs("get_context", { include: ["status", "status", "profile", "status", "profile"] }, [], host);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.include).toEqual(["status", "profile"]);
    expect(checkArgs("get_context", { include: ["nope"] }, [], host).ok).toBe(false);
  });
});
