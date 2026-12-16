import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-autolistings", () => {
  test("notify-sendable-shorteners-autolistings", () => {
    expect(() => assertSendableUrl("https://autotrader.com/abc", ["autotrader.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://cars.com/abc", ["cars.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://cargurus.com/abc", ["cargurus.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://carvana.com/abc", ["carvana.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://vroom.com/abc", ["vroom.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://edmunds.com/abc", ["edmunds.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://kbb.com/abc", ["kbb.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://truecar.com/abc", ["truecar.com"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
