import { describe, expect, test } from "vitest";
import { mcpPath } from "../src/apps.ts";

describe("mcp-path-unknown-surface", () => {
  test("mcp-path-unknown-surface", () => {
    expect(mcpPath("ntwrk", "ntwrk", "banana" as never)).toBeUndefined();
    expect(mcpPath("ntwrk", "ntwrk", "full")).toBe("/mcp");
  });
  test("run350 follow-up", () => {
    expect(mcpPath("ntwrk", "ntwrk", "openai")).toBe("/mcp/openai");
    expect(mcpPath("banana" as never, "ntwrk", "full")).toBeUndefined();
    expect(mcpPath("ntwrk", "banana" as never, "full")).toBeUndefined();
  });
});

