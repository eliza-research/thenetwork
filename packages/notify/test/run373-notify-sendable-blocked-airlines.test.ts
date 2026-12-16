import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-airlines", () => {
  test("notify-sendable-blocked-airlines", () => {
    expect(() => assertSendableUrl("https://delta.com/abc", ["delta.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://united.com/abc", ["united.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://aa.com/abc", ["aa.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://southwest.com/abc", ["southwest.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://jetblue.com/abc", ["jetblue.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://alaskaair.com/abc", ["alaskaair.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://spirit.com/abc", ["spirit.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://flyfrontier.com/abc", ["flyfrontier.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.delta.com/abc", ["app.delta.com"])).toThrow(/blocked host/); expect(assertSendableUrl("https://evildelta.com/abc", ["evildelta.com"])).toBe("https://evildelta.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
    expect(() => assertSendableUrl("https://delta.com./abc", ["delta.com."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/);
    expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q");
  });
});
