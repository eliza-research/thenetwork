import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-percent-controls", () => {
  test("notify-sendable-percent-controls", () => {
    { expect(() => assertSendableUrl("https://chatgpt.com/?q=hi%0Abye")).toThrow(/control/); expect(() => assertSendableUrl("https://claude.ai/new?q=a%1bb")).toThrow(/control/); }
    { expect(assertSendableUrl("https://chatgpt.com/?q=hi%20there")).toContain("chatgpt.com"); }
  });
});
