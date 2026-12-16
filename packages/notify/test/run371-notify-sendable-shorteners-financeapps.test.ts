import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-financeapps", () => {
  test("notify-sendable-shorteners-financeapps", () => {
    expect(() => assertSendableUrl("https://plaid.com/abc", ["plaid.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://mercury.com/abc", ["mercury.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://brex.com/abc", ["brex.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://ramp.com/abc", ["ramp.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bill.com/abc", ["bill.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://expensify.com/abc", ["expensify.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://divvy.co/abc", ["divvy.co"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://meshpayments.com/abc", ["meshpayments.com"])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://app.plaid.com/abc", ["app.plaid.com"])).toThrow(/blocked host/);
    expect(assertSendableUrl("https://evilplaid.com/abc", ["evilplaid.com"])).toBe("https://evilplaid.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
