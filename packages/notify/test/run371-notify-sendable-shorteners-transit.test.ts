import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-transit", () => {
  test("notify-sendable-shorteners-transit", () => {
    expect(() => assertSendableUrl("https://uber.com/abc", ["uber.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://lyft.com/abc", ["lyft.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://transit.app/abc", ["transit.app"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://citymapper.com/abc", ["citymapper.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://moovit.com/abc", ["moovit.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://rome2rio.com/abc", ["rome2rio.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://omio.com/abc", ["omio.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://trainline.com/abc", ["trainline.com"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
