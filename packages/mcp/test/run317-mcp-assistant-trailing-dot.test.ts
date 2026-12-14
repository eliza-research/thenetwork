import { describe, expect, test } from "vitest";
import { assistantOf } from "../src/handler.ts";

describe("mcp-assistant-trailing-dot", () => {
  test("mcp-assistant-trailing-dot", () => {
    expect(assistantOf({ redirectUris: ["https://claude.ai./cb"], surface: "full" })).toBe("claude");
  });
});
