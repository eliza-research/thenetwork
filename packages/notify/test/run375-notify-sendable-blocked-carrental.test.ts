import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-carrental", () => {
  test("notify-sendable-blocked-carrental", () => {
    expect(() => assertSendableUrl("https://enterprise.com/abc", ["enterprise.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://hertz.com/abc", ["hertz.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://avis.com/abc", ["avis.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://budget.com/abc", ["budget.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://nationalcar.com/abc", ["nationalcar.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://alamo.com/abc", ["alamo.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://dollar.com/abc", ["dollar.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://thrifty.com/abc", ["thrifty.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.enterprise.com/abc", ["app.enterprise.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://enterprise.com./abc", ["enterprise.com."])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/); expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q"); expect(assertSendableUrl("https://evilenterprise.com/abc", ["evilenterprise.com"])).toBe("https://evilenterprise.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
