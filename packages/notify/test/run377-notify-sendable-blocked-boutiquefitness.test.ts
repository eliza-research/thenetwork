import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-boutiquefitness", () => {
  test("notify-sendable-blocked-boutiquefitness", () => {
    expect(() => assertSendableUrl("https://orangetheory.com/abc", ["orangetheory.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://crossfit.com/abc", ["crossfit.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://f45training.com/abc", ["f45training.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://barrys.com/abc", ["barrys.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://soulcycle.com/abc", ["soulcycle.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://purebarre.com/abc", ["purebarre.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://clubpilates.com/abc", ["clubpilates.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://rowhousestudio.com/abc", ["rowhousestudio.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.orangetheory.com/abc", ["app.orangetheory.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://orangetheory.com./abc", ["orangetheory.com."])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/); expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q"); expect(assertSendableUrl("https://evilorangetheory.com/abc", ["evilorangetheory.com"])).toBe("https://evilorangetheory.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
    expect(() => assertSendableUrl("https://orangetheory.com../abc", ["orangetheory.com.."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://app.orangetheory.com../abc", ["app.orangetheory.com.."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://bit.ly../abc", ["bit.ly.."])).toThrow(/public shortener/);
  });
});
