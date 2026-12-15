import { describe, expect, test } from "vitest";
import { ASSISTANT_REDIRECT_HOSTS, OPENAI_REDIRECT_HOSTS, redirectUriAllowed } from "../src/handler.ts";

describe("mcp-assistant-hosts-frozen", () => {
  test("mcp-assistant-hosts-frozen", () => {
    expect(Object.isFrozen(ASSISTANT_REDIRECT_HOSTS)).toBe(true);
    expect(Object.isFrozen(ASSISTANT_REDIRECT_HOSTS.claude)).toBe(true);
    expect(ASSISTANT_REDIRECT_HOSTS.claude).toContain("claude.ai");
    expect(Object.isFrozen(OPENAI_REDIRECT_HOSTS)).toBe(true);
    expect(() => (OPENAI_REDIRECT_HOSTS as string[]).push("evil.example")).toThrow();
    expect(redirectUriAllowed("https://evil.example/callback")).toBe(false);
  });
});
