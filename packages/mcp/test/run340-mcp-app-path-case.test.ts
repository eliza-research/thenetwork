import { describe, expect, test } from "vitest";
import { appAtPath } from "../src/apps.ts";

describe("mcp-app-path-case", () => {
  test("mcp-app-path-case", () => {
    expect(appAtPath("ntwrk", "/mcp/SLOP")).toEqual({ app: "slop", surface: "full" });
    expect(appAtPath("ntwrk", "/mcp/slop")).toEqual({ app: "slop", surface: "full" });
    expect(appAtPath("ntwrk", "/mcp/bogus")).toBeUndefined();
  });
});
