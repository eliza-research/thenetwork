import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-fitness", () => {
  test("notify-sendable-blocked-fitness", () => {
    expect(() => assertSendableUrl("https://planetfitness.com/abc", ["planetfitness.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://lafitness.com/abc", ["lafitness.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://anytimefitness.com/abc", ["anytimefitness.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://equinox.com/abc", ["equinox.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://orangetheoryfitness.com/abc", ["orangetheoryfitness.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://goldsgym.com/abc", ["goldsgym.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://crunch.com/abc", ["crunch.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://lifetime.life/abc", ["lifetime.life"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.planetfitness.com/abc", ["app.planetfitness.com"])).toThrow(/blocked host/); expect(assertSendableUrl("https://evilplanetfitness.com/abc", ["evilplanetfitness.com"])).toBe("https://evilplanetfitness.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
    expect(() => assertSendableUrl("https://planetfitness.com./abc", ["planetfitness.com."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/);
    expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q");
  });
});
