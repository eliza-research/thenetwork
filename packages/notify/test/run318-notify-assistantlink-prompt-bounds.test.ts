import { describe, expect, test } from "vitest";
import { assistantLink, updatePrompt } from "../src/links.ts";

describe("notify-assistantlink-prompt-bounds", () => {
  test("notify-assistantlink-prompt-bounds", () => {
    expect(() => assistantLink("claude", "   ")).toThrow(/prompt/);
    expect(() => assistantLink("claude", "x".repeat(81))).toThrow(/prompt/);
    expect(assistantLink("claude", updatePrompt("T-7F3K9Q"))).toContain("T-7F3K9Q");
  });
});
