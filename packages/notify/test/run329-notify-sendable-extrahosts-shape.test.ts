import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-extrahosts-shape", () => {
  test("notify-sendable-extrahosts-shape", () => {
    expect(() => assertSendableUrl("https://example.com/x", "example.com" as never)).toThrow(/extraHosts/);
    expect(assertSendableUrl("https://example.com/x", [" EXAMPLE.com. "])).toBe("https://example.com/x"); expect(() => assertSendableUrl("https://evil.example/x", ["example.com"])).toThrow(/host not allowed/);
  });
});
