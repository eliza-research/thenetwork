import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-ref-underscore", () => {
  test("mcp-ref-underscore", () => {
    const host = defaultApps().slop;
    const result = checkArgs("pause_looking_for", { ref: "INT_ABCDEFGHIJKL" }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.ref).toBe("INT-ABCDEFGHIJKL");
  });
});
