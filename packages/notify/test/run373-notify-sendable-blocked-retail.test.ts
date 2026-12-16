import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-retail", () => {
  test("notify-sendable-blocked-retail", () => {
    expect(() => assertSendableUrl("https://amazon.com/abc", ["amazon.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://walmart.com/abc", ["walmart.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://target.com/abc", ["target.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bestbuy.com/abc", ["bestbuy.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://costco.com/abc", ["costco.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://homedepot.com/abc", ["homedepot.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://lowes.com/abc", ["lowes.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://wayfair.com/abc", ["wayfair.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.amazon.com/abc", ["app.amazon.com"])).toThrow(/blocked host/); expect(assertSendableUrl("https://evilamazon.com/abc", ["evilamazon.com"])).toBe("https://evilamazon.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
    expect(() => assertSendableUrl("https://amazon.com./abc", ["amazon.com."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/);
    expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q");
  });
});
