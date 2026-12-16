import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-restaurants", () => {
  test("notify-sendable-blocked-restaurants", () => {
    expect(() => assertSendableUrl("https://mcdonalds.com/abc", ["mcdonalds.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://starbucks.com/abc", ["starbucks.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://chipotle.com/abc", ["chipotle.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://dominos.com/abc", ["dominos.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://pizzahut.com/abc", ["pizzahut.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://subway.com/abc", ["subway.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://wendys.com/abc", ["wendys.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://tacobell.com/abc", ["tacobell.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.mcdonalds.com/abc", ["app.mcdonalds.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://mcdonalds.com./abc", ["mcdonalds.com."])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/); expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q"); expect(assertSendableUrl("https://evilmcdonalds.com/abc", ["evilmcdonalds.com"])).toBe("https://evilmcdonalds.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
    expect(() => assertSendableUrl("https://mcdonalds.com../abc", ["mcdonalds.com.."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://app.mcdonalds.com../abc", ["app.mcdonalds.com.."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://bit.ly../abc", ["bit.ly.."])).toThrow(/public shortener/);
  });
});
