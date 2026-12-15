import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-manage-disable-single-string", () => {
  test("mcp-manage-disable-single-string", () => {
    const host = defaultApps().ntwrk;
    const result = checkArgs("manage_domains", { disable: "dating" }, ["ntwrk"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.domains?.disable).toEqual(["dating"]);
  });
});
