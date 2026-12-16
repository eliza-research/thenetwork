import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-utilities", () => {
  test("notify-sendable-blocked-utilities", () => {
    expect(() => assertSendableUrl("https://duke-energy.com/abc", ["duke-energy.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://pge.com/abc", ["pge.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://sce.com/abc", ["sce.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://coned.com/abc", ["coned.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://exeloncorp.com/abc", ["exeloncorp.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://xcelenergy.com/abc", ["xcelenergy.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://dominionenergy.com/abc", ["dominionenergy.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://entergy.com/abc", ["entergy.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.duke-energy.com/abc", ["app.duke-energy.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://duke-energy.com./abc", ["duke-energy.com."])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/); expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q"); expect(assertSendableUrl("https://evilduke-energy.com/abc", ["evilduke-energy.com"])).toBe("https://evilduke-energy.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
    expect(() => assertSendableUrl("https://duke-energy.com../abc", ["duke-energy.com.."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://app.duke-energy.com../abc", ["app.duke-energy.com.."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://bit.ly../abc", ["bit.ly.."])).toThrow(/public shortener/);
  });
});
