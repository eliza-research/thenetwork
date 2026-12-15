import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-extrahost-scheme", () => {
  test("notify-sendable-extrahost-scheme", () => {
    { expect(assertSendableUrl("https://example.com/t/T-7F3K9Q", ["https://example.com"])).toContain("example.com"); }
    { expect(() => assertSendableUrl("https://other.example/t/T-7F3K9Q", ["https://example.com"])).toThrow(/host not allowed/); }
  });
});
