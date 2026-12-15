import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-brand", () => {
  test("notify-sendable-shorteners-brand", () => {
    { expect(() => assertSendableUrl("https://aka.ms/abc", ["aka.ms"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://amzn.to/abc", ["amzn.to"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://a.co/abc", ["a.co"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://g.co/abc", ["g.co"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://fb.me/abc", ["fb.me"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://wp.me/abc", ["wp.me"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://pin.it/abc", ["pin.it"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://apple.co/abc", ["apple.co"])).toThrow(/shortener/); }
    { expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q"); }
  });
});
