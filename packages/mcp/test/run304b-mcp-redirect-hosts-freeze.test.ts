import { describe, expect, test } from "vitest";
import { ASSISTANT_REDIRECT_HOSTS, assistantOf, OPENAI_REDIRECT_HOSTS } from "../src/handler.ts";

describe("mcp redirect hosts freeze", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(OPENAI_REDIRECT_HOSTS)).toBe(true);
    expect(Object.isFrozen(ASSISTANT_REDIRECT_HOSTS)).toBe(true);
    expect(Object.isFrozen(ASSISTANT_REDIRECT_HOSTS.claude)).toBe(true);
    expect(() => (OPENAI_REDIRECT_HOSTS as string[]).push("evil.example")).toThrow();
    expect(assistantOf({ redirectUris: ["https://chatgpt.com/callback"], surface: "full" })).toBe("chatgpt");
  });
});
