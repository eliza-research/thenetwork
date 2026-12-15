import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-firstname-two-words", () => {
  test("mcp-firstname-two-words", () => {
    const host = defaultApps().ntwrk;
    const result = checkArgs("prepare_signup", { firstName: "Mary Jane" }, ["ntwrk"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.draft?.firstName).toBe("Mary Jane");
    expect(checkArgs("prepare_signup", { firstName: "Mary  Jane" }, ["ntwrk"], host).ok).toBe(false);
  });
});
