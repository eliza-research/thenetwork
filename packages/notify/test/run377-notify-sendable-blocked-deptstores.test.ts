import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-deptstores", () => {
  test("notify-sendable-blocked-deptstores", () => {
    expect(() => assertSendableUrl("https://macys.com/abc", ["macys.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://nordstrom.com/abc", ["nordstrom.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://kohls.com/abc", ["kohls.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://jcpenney.com/abc", ["jcpenney.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://dillards.com/abc", ["dillards.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://belk.com/abc", ["belk.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://boscovs.com/abc", ["boscovs.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://vonmaur.com/abc", ["vonmaur.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.macys.com/abc", ["app.macys.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://macys.com./abc", ["macys.com."])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/); expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q"); expect(assertSendableUrl("https://evilmacys.com/abc", ["evilmacys.com"])).toBe("https://evilmacys.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
    expect(() => assertSendableUrl("https://macys.com../abc", ["macys.com.."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://app.macys.com../abc", ["app.macys.com.."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://bit.ly../abc", ["bit.ly.."])).toThrow(/public shortener/);
  });
});
