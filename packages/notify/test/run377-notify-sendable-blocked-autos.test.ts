import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-autos", () => {
  test("notify-sendable-blocked-autos", () => {
    expect(() => assertSendableUrl("https://ford.com/abc", ["ford.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://chevrolet.com/abc", ["chevrolet.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://toyota.com/abc", ["toyota.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://honda.com/abc", ["honda.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://nissanusa.com/abc", ["nissanusa.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://hyundaiusa.com/abc", ["hyundaiusa.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://kia.com/abc", ["kia.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://tesla.com/abc", ["tesla.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.ford.com/abc", ["app.ford.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://ford.com./abc", ["ford.com."])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/); expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q"); expect(assertSendableUrl("https://evilford.com/abc", ["evilford.com"])).toBe("https://evilford.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
    expect(() => assertSendableUrl("https://ford.com../abc", ["ford.com.."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://app.ford.com../abc", ["app.ford.com.."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://bit.ly../abc", ["bit.ly.."])).toThrow(/public shortener/);
  });
});
