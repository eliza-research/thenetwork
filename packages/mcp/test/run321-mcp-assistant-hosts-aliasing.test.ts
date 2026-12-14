import { describe, expect, test } from "vitest";
import { ASSISTANT_REDIRECT_HOSTS, OPENAI_REDIRECT_HOSTS } from "../src/handler.ts";

describe("mcp-assistant-hosts-aliasing", () => {
  test("mcp-assistant-hosts-aliasing", () => {
    expect(ASSISTANT_REDIRECT_HOSTS.chatgpt).not.toBe(OPENAI_REDIRECT_HOSTS);
    expect(ASSISTANT_REDIRECT_HOSTS.chatgpt).toEqual(OPENAI_REDIRECT_HOSTS);
  });
});
