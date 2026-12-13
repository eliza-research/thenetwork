import { describe, expect, test } from "vitest";
import { appAtPath } from "../src/apps.ts";
describe("appAtPath normalisation", () => {
  test("padded, upper-case and trailing-slash paths resolve like the canonical path", () => {
    expect(appAtPath("ntwrk", "/mcp/slop")).toEqual({ app: "slop", surface: "full" });
    expect(appAtPath("ntwrk", " /mcp/slop ")).toEqual({ app: "slop", surface: "full" });
    expect(appAtPath("ntwrk", "/MCP/SLOP")).toEqual({ app: "slop", surface: "full" });
    expect(appAtPath("ntwrk", "/mcp/slop/")).toEqual({ app: "slop", surface: "full" });
    expect(appAtPath("ntwrk", "/mcp/banana")).toBeUndefined();
  });
});
