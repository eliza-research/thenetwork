import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-context-sections-alias", () => {
  test("mcp-context-sections-alias", () => {
    const host = defaultApps().slop;
    const result = checkArgs("get_context", { sections: ["status"] }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.include).toEqual(["status"]);
  });
});
