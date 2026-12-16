import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-booking", () => {
  test("notify-sendable-shorteners-booking", () => {
    expect(() => assertSendableUrl("https://forms.gle/abc", ["forms.gle"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://calendly.com/abc", ["calendly.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://cal.com/abc", ["cal.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://tidycal.com/abc", ["tidycal.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://youcanbook.me/abc", ["youcanbook.me"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://doodle.com/abc", ["doodle.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://when2meet.com/abc", ["when2meet.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://zcal.co/abc", ["zcal.co"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
