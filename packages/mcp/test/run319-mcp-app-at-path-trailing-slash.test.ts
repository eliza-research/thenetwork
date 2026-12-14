import { describe, expect, test } from "vitest";
import { appAtPath } from "../src/apps.ts";

describe("mcp-app-at-path-trailing-slash", () => {
  test("mcp-app-at-path-trailing-slash", () => {
    expect(appAtPath("ntwrk", "/mcp/")).toEqual({ app: "ntwrk", surface: "full" });
    expect(appAtPath("ntwrk", "/mcp/openai/")).toEqual({ app: "ntwrk", surface: "openai" });
    expect(appAtPath("ntwrk", "/mcp")).toEqual({ app: "ntwrk", surface: "full" });
  });
});
