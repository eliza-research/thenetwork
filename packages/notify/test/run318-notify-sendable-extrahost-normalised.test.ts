import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-extrahost-normalised", () => {
  test("notify-sendable-extrahost-normalised", () => {
    expect(assertSendableUrl("https://example.com/x", [" Example.COM. "])).toBe("https://example.com/x");
    expect(() => assertSendableUrl("https://example.com/x", ["other.example"])).toThrow(/host not allowed/);
  });
});
