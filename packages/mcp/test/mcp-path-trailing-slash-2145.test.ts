import { describe, expect, test } from "vitest";
import { appAtPath } from "../src/apps.ts";

describe("appAtPath trailing slash", () => {
  test("a trailing slash still names the same endpoint", () => {
    expect(appAtPath("ntwrk", "/mcp/")).toEqual({ app: "ntwrk", surface: "full" });
    expect(appAtPath("ntwrk", "/mcp/slop/")).toEqual({ app: "love", surface: "full" });
    expect(appAtPath("ntwrk", "/mcp/slop/openai/")).toEqual({ app: "love", surface: "openai" });
  });

  test("paths without a trailing slash and unknown paths are unchanged", () => {
    expect(appAtPath("ntwrk", "/mcp")).toEqual({ app: "ntwrk", surface: "full" });
    expect(appAtPath("ntwrk", "/mcp/slop")).toEqual({ app: "love", surface: "full" });
    expect(appAtPath("ntwrk", "/mcp/nope/")).toBeUndefined();
    expect(appAtPath("ntwrk", "/other/")).toBeUndefined();
  });
});
