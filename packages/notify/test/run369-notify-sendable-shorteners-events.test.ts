import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-events", () => {
  test("notify-sendable-shorteners-events", () => {
    expect(() => assertSendableUrl("https://meetup.com/abc", ["meetup.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://lu.ma/abc", ["lu.ma"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://posh.vip/abc", ["posh.vip"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://dice.fm/abc", ["dice.fm"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://ra.co/abc", ["ra.co"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://tickettailor.com/abc", ["tickettailor.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://humanitix.com/abc", ["humanitix.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://eventcube.io/abc", ["eventcube.io"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
