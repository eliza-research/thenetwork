import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-travelstays", () => {
  test("notify-sendable-shorteners-travelstays", () => {
    expect(() => assertSendableUrl("https://airbnb.com/abc", ["airbnb.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://vrbo.com/abc", ["vrbo.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://booking.com/abc", ["booking.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://expedia.com/abc", ["expedia.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://hotels.com/abc", ["hotels.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://kayak.com/abc", ["kayak.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://priceline.com/abc", ["priceline.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://agoda.com/abc", ["agoda.com"])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://app.airbnb.com/abc", ["app.airbnb.com"])).toThrow(/blocked host/);
    expect(assertSendableUrl("https://evilairbnb.com/abc", ["evilairbnb.com"])).toBe("https://evilairbnb.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
