import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-cruises", () => {
  test("notify-sendable-blocked-cruises", () => {
    expect(() => assertSendableUrl("https://carnival.com/abc", ["carnival.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://royalcaribbean.com/abc", ["royalcaribbean.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://ncl.com/abc", ["ncl.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://princess.com/abc", ["princess.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://hollandamerica.com/abc", ["hollandamerica.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://celebritycruises.com/abc", ["celebritycruises.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://msccruises.com/abc", ["msccruises.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://cunard.com/abc", ["cunard.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.carnival.com/abc", ["app.carnival.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://carnival.com./abc", ["carnival.com."])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/); expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q"); expect(assertSendableUrl("https://evilcarnival.com/abc", ["evilcarnival.com"])).toBe("https://evilcarnival.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
