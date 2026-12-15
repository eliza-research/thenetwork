import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-include-single-string", () => {
  test("mcp-include-single-string", () => {
    const host = defaultApps().ntwrk;
    const result = checkArgs("get_context", { include: "status" }, ["ntwrk"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.include).toEqual(["status"]);
    expect(checkArgs("get_context", { include: "everything" }, ["ntwrk"], host).ok).toBe(false);
  });
});
