import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts"; import { checkArgs } from "../src/tools.ts";

describe("mcp-tools-firstname-repeated-separator", () => {
  test("mcp-tools-firstname-repeated-separator", () => {
    const host = defaultApps().ntwrk; expect(checkArgs("prepare_signup", { firstName: "Mary--Jane" }, ["ntwrk"], host).ok).toBe(false); expect(checkArgs("prepare_signup", { firstName: "Mary\u2019\u2019Jane" }, ["ntwrk"], host).ok).toBe(false);
    expect(checkArgs("prepare_signup", { firstName: "Mary-Jane" }, ["ntwrk"], host).ok).toBe(true);
  });
});
