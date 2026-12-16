import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-mealkits", () => {
  test("notify-sendable-blocked-mealkits", () => {
    expect(() => assertSendableUrl("https://hellofresh.com/abc", ["hellofresh.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://blueapron.com/abc", ["blueapron.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://homechef.com/abc", ["homechef.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://factor75.com/abc", ["factor75.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://everyplate.com/abc", ["everyplate.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://greenchef.com/abc", ["greenchef.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://sunbasket.com/abc", ["sunbasket.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://hungryroot.com/abc", ["hungryroot.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.hellofresh.com/abc", ["app.hellofresh.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://hellofresh.com./abc", ["hellofresh.com."])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/); expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q"); expect(assertSendableUrl("https://evilhellofresh.com/abc", ["evilhellofresh.com"])).toBe("https://evilhellofresh.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
