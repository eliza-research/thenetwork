import { describe, expect, it } from "vitest";
import { assertSendableUrl } from "../src/links.ts";
describe("assertSendableUrl extra hosts", () => {
  it("a padded or trailing-dot extra host still matches", () => {
    expect(assertSendableUrl("https://example.com/t/x", [" EXAMPLE.com "])).toBe("https://example.com/t/x");
    expect(assertSendableUrl("https://example.com/t/x", ["example.com."])).toBe("https://example.com/t/x");
    expect(() => assertSendableUrl("https://evil.example/t/x", ["example.com"])).toThrow(/not allowed/);
  });
});
