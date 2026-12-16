import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-ticketing", () => {
  test("notify-sendable-blocked-ticketing", () => {
    expect(() => assertSendableUrl("https://ticketmaster.com/abc", ["ticketmaster.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://stubhub.com/abc", ["stubhub.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://seatgeek.com/abc", ["seatgeek.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://vividseats.com/abc", ["vividseats.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://axs.com/abc", ["axs.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://universe.com/abc", ["universe.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://tixr.com/abc", ["tixr.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://showclix.com/abc", ["showclix.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.ticketmaster.com/abc", ["app.ticketmaster.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://ticketmaster.com./abc", ["ticketmaster.com."])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/); expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q"); expect(assertSendableUrl("https://evilticketmaster.com/abc", ["evilticketmaster.com"])).toBe("https://evilticketmaster.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
    expect(() => assertSendableUrl("https://ticketmaster.com../abc", ["ticketmaster.com.."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://app.ticketmaster.com../abc", ["app.ticketmaster.com.."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://bit.ly../abc", ["bit.ly.."])).toThrow(/public shortener/);
  });
});
