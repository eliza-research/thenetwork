import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-pharmacy", () => {
  test("notify-sendable-blocked-pharmacy", () => {
    expect(() => assertSendableUrl("https://cvs.com/abc", ["cvs.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://walgreens.com/abc", ["walgreens.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://riteaid.com/abc", ["riteaid.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://capsule.com/abc", ["capsule.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://alto.com/abc", ["alto.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://healthwarehouse.com/abc", ["healthwarehouse.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://honeybeehealth.com/abc", ["honeybeehealth.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://nowrx.com/abc", ["nowrx.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.cvs.com/abc", ["app.cvs.com"])).toThrow(/blocked host/); expect(assertSendableUrl("https://evilcvs.com/abc", ["evilcvs.com"])).toBe("https://evilcvs.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
    expect(() => assertSendableUrl("https://cvs.com./abc", ["cvs.com."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/);
    expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q");
  });
});
