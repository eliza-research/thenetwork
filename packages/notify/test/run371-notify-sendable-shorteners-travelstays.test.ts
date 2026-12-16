import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-travelstays", () => {
  test("notify-sendable-shorteners-travelstays", () => {
    expect(() => assertSendableUrl("https://airbnb.com/abc", ["airbnb.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://vrbo.com/abc", ["vrbo.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://booking.com/abc", ["booking.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://expedia.com/abc", ["expedia.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://hotels.com/abc", ["hotels.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://kayak.com/abc", ["kayak.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://priceline.com/abc", ["priceline.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://agoda.com/abc", ["agoda.com"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
