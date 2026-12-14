import { describe, expect, it } from "vitest";
import { appAtPath } from "../src/apps.ts";

describe("appAtPath canonical spelling", () => {
  it("a trailing slash or capitalised segment names the same endpoint", () => {
    expect(appAtPath("ntwrk", "/mcp/")).toEqual(appAtPath("ntwrk", "/mcp"));
    expect(appAtPath("ntwrk", "/mcp/OpenAI")).toEqual({ app: "ntwrk", surface: "openai" });
    expect(appAtPath("ntwrk", "/mcp/slop/")).toEqual(appAtPath("ntwrk", "/mcp/slop"));
  });
});
