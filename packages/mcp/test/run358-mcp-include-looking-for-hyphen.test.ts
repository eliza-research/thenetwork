import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-include-looking-for-hyphen", () => {
  test("mcp-include-looking-for-hyphen", () => {
    const host = defaultApps().slop;
    const result = checkArgs("get_context", { include: ["looking-for"] }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.include).toEqual(["looking_for"]);
  });
});
