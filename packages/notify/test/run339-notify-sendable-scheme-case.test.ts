import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-scheme-case", () => {
  test("notify-sendable-scheme-case", () => {
    expect(assertSendableUrl("HTTPS://CLAUDE.AI/new?q=hi")).toBe("https://claude.ai/new?q=hi");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
