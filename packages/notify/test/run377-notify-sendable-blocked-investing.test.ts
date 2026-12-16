import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-investing", () => {
  test("notify-sendable-blocked-investing", () => {
    expect(() => assertSendableUrl("https://fidelity.com/abc", ["fidelity.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://schwab.com/abc", ["schwab.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://vanguard.com/abc", ["vanguard.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://etrade.com/abc", ["etrade.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://robinhood.com/abc", ["robinhood.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://interactivebrokers.com/abc", ["interactivebrokers.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://webull.com/abc", ["webull.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://tdameritrade.com/abc", ["tdameritrade.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.fidelity.com/abc", ["app.fidelity.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://fidelity.com./abc", ["fidelity.com."])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/); expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q"); expect(assertSendableUrl("https://evilfidelity.com/abc", ["evilfidelity.com"])).toBe("https://evilfidelity.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
    expect(() => assertSendableUrl("https://fidelity.com../abc", ["fidelity.com.."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://app.fidelity.com../abc", ["app.fidelity.com.."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://bit.ly../abc", ["bit.ly.."])).toThrow(/public shortener/);
  });
});
