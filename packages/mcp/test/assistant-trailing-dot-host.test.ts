import { describe, expect, test } from "vitest";
import { assistantOf } from "../src/handler.ts";

describe("assistantOf trailing-dot redirect hosts", () => {
  test("recognizes assistant hosts written as fully qualified names", () => {
    expect(assistantOf({ surface: "full", redirectUris: ["https://chatgpt.com./oauth/callback"] })).toBe("chatgpt");
    expect(assistantOf({ surface: "full", redirectUris: ["https://claude.ai./oauth/callback"] })).toBe("claude");
    expect(assistantOf({ surface: "full", redirectUris: ["https://grok.com./oauth/callback"] })).toBe("grok");
  });

  test("still rejects lookalike hosts with a trailing dot", () => {
    expect(assistantOf({ surface: "full", redirectUris: ["https://evilchatgpt.com./oauth/callback"] })).toBe("web");
    expect(assistantOf({ surface: "full", redirectUris: ["https://chatgpt.com.evil.example./oauth/callback"] })).toBe("web");
  });
});
