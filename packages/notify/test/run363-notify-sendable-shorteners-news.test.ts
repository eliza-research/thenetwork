import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-news", () => {
  test("notify-sendable-shorteners-news", () => {
    expect(() => assertSendableUrl("https://pin.it/abc", ["pin.it"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://apple.co/abc", ["apple.co"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://bbc.in/abc", ["bbc.in"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://cnn.it/abc", ["cnn.it"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://bloom.bg/abc", ["bloom.bg"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://f24.my/abc", ["f24.my"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://politi.co/abc", ["politi.co"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://hill.cm/abc", ["hill.cm"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
