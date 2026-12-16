import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-commerce", () => {
  test("notify-sendable-shorteners-commerce", () => {
    expect(() => assertSendableUrl("https://etsy.me/abc", ["etsy.me"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://tgt.gy/abc", ["tgt.gy"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://ebay.to/abc", ["ebay.to"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://walmrt.co/abc", ["walmrt.co"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://homedepot.co/abc", ["homedepot.co"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://low.es/abc", ["low.es"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://chwy.me/abc", ["chwy.me"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://ikea.page/abc", ["ikea.page"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
