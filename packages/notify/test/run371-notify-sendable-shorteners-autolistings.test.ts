import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-autolistings", () => {
  test("notify-sendable-shorteners-autolistings", () => {
    expect(() => assertSendableUrl("https://autotrader.com/abc", ["autotrader.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://cars.com/abc", ["cars.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://cargurus.com/abc", ["cargurus.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://carvana.com/abc", ["carvana.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://vroom.com/abc", ["vroom.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://edmunds.com/abc", ["edmunds.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://kbb.com/abc", ["kbb.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://truecar.com/abc", ["truecar.com"])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://app.autotrader.com/abc", ["app.autotrader.com"])).toThrow(/blocked host/);
    expect(assertSendableUrl("https://evilautotrader.com/abc", ["evilautotrader.com"])).toBe("https://evilautotrader.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
