import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-include-camel-lookingfor", () => {
  test("mcp-include-camel-lookingfor", () => {
    const host = defaultApps().slop;
    const result = checkArgs("get_context", { include: ["lookingFor"] }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.include).toEqual(["looking_for"]);
  });
});
