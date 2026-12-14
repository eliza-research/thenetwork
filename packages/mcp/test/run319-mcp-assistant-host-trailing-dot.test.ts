import { describe, expect, test } from "vitest";
import { assistantOf } from "../src/handler.ts";

describe("mcp-assistant-host-trailing-dot", () => {
  test("mcp-assistant-host-trailing-dot", () => {
    expect(assistantOf({ redirectUris: ["https://claude.ai./cb"], surface: "full" })).toBe("claude");
    expect(assistantOf({ redirectUris: ["https://claude.ai/cb"], surface: "full" })).toBe("claude");
    expect(assistantOf({ redirectUris: ["https://example.com/cb"], surface: "full" })).toBe("web");
  });
});
