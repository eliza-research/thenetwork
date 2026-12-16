import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-financeapps", () => {
  test("notify-sendable-shorteners-financeapps", () => {
    expect(() => assertSendableUrl("https://plaid.com/abc", ["plaid.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://mercury.com/abc", ["mercury.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://brex.com/abc", ["brex.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://ramp.com/abc", ["ramp.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://bill.com/abc", ["bill.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://expensify.com/abc", ["expensify.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://divvy.co/abc", ["divvy.co"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://meshpayments.com/abc", ["meshpayments.com"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
