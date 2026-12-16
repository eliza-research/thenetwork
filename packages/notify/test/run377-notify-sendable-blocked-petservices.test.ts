import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-petservices", () => {
  test("notify-sendable-blocked-petservices", () => {
    expect(() => assertSendableUrl("https://rover.com/abc", ["rover.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://wagwalking.com/abc", ["wagwalking.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://petfinder.com/abc", ["petfinder.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://adoptapet.com/abc", ["adoptapet.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://petmd.com/abc", ["petmd.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://akc.org/abc", ["akc.org"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://thefarmersdog.com/abc", ["thefarmersdog.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://fetchpet.com/abc", ["fetchpet.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.rover.com/abc", ["app.rover.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://rover.com./abc", ["rover.com."])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/); expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q"); expect(assertSendableUrl("https://evilrover.com/abc", ["evilrover.com"])).toBe("https://evilrover.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
    expect(() => assertSendableUrl("https://rover.com../abc", ["rover.com.."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://app.rover.com../abc", ["app.rover.com.."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://bit.ly../abc", ["bit.ly.."])).toThrow(/public shortener/);
  });
});
