import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-cryptoexchanges", () => {
  test("notify-sendable-blocked-cryptoexchanges", () => {
    expect(() => assertSendableUrl("https://coinbase.com/abc", ["coinbase.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://binance.com/abc", ["binance.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://kraken.com/abc", ["kraken.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://gemini.com/abc", ["gemini.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bitstamp.net/abc", ["bitstamp.net"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bitfinex.com/abc", ["bitfinex.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://kucoin.com/abc", ["kucoin.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bybit.com/abc", ["bybit.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.coinbase.com/abc", ["app.coinbase.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://coinbase.com./abc", ["coinbase.com."])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/); expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q"); expect(assertSendableUrl("https://evilcoinbase.com/abc", ["evilcoinbase.com"])).toBe("https://evilcoinbase.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
