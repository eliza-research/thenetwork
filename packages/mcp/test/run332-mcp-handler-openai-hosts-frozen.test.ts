import { describe, expect, test } from "vitest";
import { ASSISTANT_REDIRECT_HOSTS, OPENAI_REDIRECT_HOSTS } from "../src/handler.ts";

describe("mcp-handler-openai-hosts-frozen", () => {
  test("mcp-handler-openai-hosts-frozen", () => {
    expect(Object.isFrozen(OPENAI_REDIRECT_HOSTS)).toBe(true); expect(Object.isFrozen(ASSISTANT_REDIRECT_HOSTS)).toBe(true); expect(OPENAI_REDIRECT_HOSTS).toContain("chatgpt.com");
    expect(ASSISTANT_REDIRECT_HOSTS.chatgpt).toContain("chatgpt.com");
  });
});
