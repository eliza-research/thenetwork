import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-location", () => {
  test("notify-sendable-shorteners-location", () => {
    expect(() => assertSendableUrl("https://what3words.com/abc", ["what3words.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://plus.codes/abc", ["plus.codes"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://mapy.cz/abc", ["mapy.cz"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://osm.org/abc", ["osm.org"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://waze.com/abc", ["waze.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://here.com/abc", ["here.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://mapquest.com/abc", ["mapquest.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://geohash.org/abc", ["geohash.org"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
