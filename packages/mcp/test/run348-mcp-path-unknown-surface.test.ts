import { describe, expect, test } from "vitest";
import { mcpPath } from "../src/apps.ts";

describe("mcp-path-unknown-surface", () => {
  test("mcp-path-unknown-surface", () => {
    expect(mcpPath("ntwrk", "ntwrk", "banana" as never)).toBeUndefined();
    expect(mcpPath("ntwrk", "ntwrk", "full")).toBe("/mcp");
  });
});
