import { describe, expect, test } from "vitest";
import { appAtPath } from "../src/apps.ts";

describe("mcp-app-at-path-fragment", () => {
  test("mcp-app-at-path-fragment", () => {
    expect(appAtPath("ntwrk", "/mcp#top")).toEqual({ app: "ntwrk", surface: "full" });
    expect(appAtPath("ntwrk", "/mcp/openai#top")).toEqual({ app: "ntwrk", surface: "openai" });
    expect(appAtPath("ntwrk", "/mcp")).toEqual({ app: "ntwrk", surface: "full" });
  });
});
