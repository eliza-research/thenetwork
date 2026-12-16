import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-resale", () => {
  test("notify-sendable-shorteners-resale", () => {
    expect(() => assertSendableUrl("https://depop.com/abc", ["depop.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://grailed.com/abc", ["grailed.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://poshmark.com/abc", ["poshmark.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://mercari.com/abc", ["mercari.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://vinted.com/abc", ["vinted.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://thredup.com/abc", ["thredup.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://stockx.com/abc", ["stockx.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://goat.com/abc", ["goat.com"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
