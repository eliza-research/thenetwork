import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-telecom", () => {
  test("notify-sendable-blocked-telecom", () => {
    expect(() => assertSendableUrl("https://verizon.com/abc", ["verizon.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://att.com/abc", ["att.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://t-mobile.com/abc", ["t-mobile.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://xfinity.com/abc", ["xfinity.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://spectrum.com/abc", ["spectrum.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://cox.com/abc", ["cox.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://frontier.com/abc", ["frontier.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://optimum.com/abc", ["optimum.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.verizon.com/abc", ["app.verizon.com"])).toThrow(/blocked host/); expect(assertSendableUrl("https://evilverizon.com/abc", ["evilverizon.com"])).toBe("https://evilverizon.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
    expect(() => assertSendableUrl("https://verizon.com./abc", ["verizon.com."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/);
    expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q");
  });
});
