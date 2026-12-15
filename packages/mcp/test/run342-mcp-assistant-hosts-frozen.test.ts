import { describe, expect, test } from "vitest";
import { ASSISTANT_REDIRECT_HOSTS } from "../src/handler.ts";

describe("mcp-assistant-hosts-frozen", () => {
  test("mcp-assistant-hosts-frozen", () => {
    expect(Object.isFrozen(ASSISTANT_REDIRECT_HOSTS)).toBe(true);
    expect(Object.isFrozen(ASSISTANT_REDIRECT_HOSTS.claude)).toBe(true);
    expect(ASSISTANT_REDIRECT_HOSTS.claude).toContain("claude.ai");
  });
});
