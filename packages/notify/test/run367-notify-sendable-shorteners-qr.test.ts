import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-qr", () => {
  test("notify-sendable-shorteners-qr", () => {
    expect(() => assertSendableUrl("https://qrco.de/abc", ["qrco.de"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://qrs.ly/abc", ["qrs.ly"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://qr.link/abc", ["qr.link"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://qr.io/abc", ["qr.io"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://scan.page/abc", ["scan.page"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://me-qr.com/abc", ["me-qr.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://qrcode.link/abc", ["qrcode.link"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://qr1.be/abc", ["qr1.be"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
