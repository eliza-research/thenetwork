import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-hotelchains", () => {
  test("notify-sendable-blocked-hotelchains", () => {
    expect(() => assertSendableUrl("https://marriott.com/abc", ["marriott.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://hilton.com/abc", ["hilton.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://hyatt.com/abc", ["hyatt.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://ihg.com/abc", ["ihg.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://wyndhamhotels.com/abc", ["wyndhamhotels.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://choicehotels.com/abc", ["choicehotels.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bestwestern.com/abc", ["bestwestern.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://radissonhotels.com/abc", ["radissonhotels.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.marriott.com/abc", ["app.marriott.com"])).toThrow(/blocked host/); expect(assertSendableUrl("https://evilmarriott.com/abc", ["evilmarriott.com"])).toBe("https://evilmarriott.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
    expect(() => assertSendableUrl("https://marriott.com./abc", ["marriott.com."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/);
    expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q");
  });
});
