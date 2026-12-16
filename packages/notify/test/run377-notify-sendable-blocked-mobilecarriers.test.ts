import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-mobilecarriers", () => {
  test("notify-sendable-blocked-mobilecarriers", () => {
    expect(() => assertSendableUrl("https://tmobile.com/abc", ["tmobile.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://visible.com/abc", ["visible.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://mintmobile.com/abc", ["mintmobile.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://usmobile.com/abc", ["usmobile.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://cricketwireless.com/abc", ["cricketwireless.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://boostmobile.com/abc", ["boostmobile.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://metrobyt-mobile.com/abc", ["metrobyt-mobile.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://googlefi.com/abc", ["googlefi.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.tmobile.com/abc", ["app.tmobile.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://tmobile.com./abc", ["tmobile.com."])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/); expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q"); expect(assertSendableUrl("https://eviltmobile.com/abc", ["eviltmobile.com"])).toBe("https://eviltmobile.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
    expect(() => assertSendableUrl("https://tmobile.com../abc", ["tmobile.com.."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://app.tmobile.com../abc", ["app.tmobile.com.."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://bit.ly../abc", ["bit.ly.."])).toThrow(/public shortener/);
  });
});
