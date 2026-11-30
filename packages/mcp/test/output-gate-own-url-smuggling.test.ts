import { describe, expect, test } from "vitest";
import { outputLeaks, passesOutputGate } from "../src/leaks.ts";

describe("MCP output gate blocks third-party contact smuggling in first-party app URLs", () => {
  test("rejects third-party domains and social handles smuggled in query, fragment, or path of first-party app URLs", () => {
    const smuggled = [
      "Check https://peon.biz/?next=evil.com for details.",
      "Open https://ntwrk.party/#instagram.com/alice to connect.",
      "Visit https://slop.date/redirect/phish.io now.",
      "See https://friends.help/?ref=t.me/alice_nyc for updates.",
    ];
    for (const text of smuggled) {
      expect(passesOutputGate(text), text).toBe(false);
      expect(outputLeaks(text).length, text).toBeGreaterThan(0);
    }
  });

  test("still allows clean first-party app URLs and MCP endpoints", () => {
    expect(passesOutputGate("Open https://peon.biz to check your settings.")).toBe(true);
    expect(passesOutputGate("Connect at https://ntwrk.party/mcp/slop/openai for updates.")).toBe(true);
    expect(passesOutputGate("Sign in at https://slop.date/mcp or https://friends.help.")).toBe(true);
  });
});
