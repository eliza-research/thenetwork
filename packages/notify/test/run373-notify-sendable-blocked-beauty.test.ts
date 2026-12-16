import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-beauty", () => {
  test("notify-sendable-blocked-beauty", () => {
    expect(() => assertSendableUrl("https://ulta.com/abc", ["ulta.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://sephora.com/abc", ["sephora.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://sallybeauty.com/abc", ["sallybeauty.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://greatclips.com/abc", ["greatclips.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://sportclips.com/abc", ["sportclips.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://supercuts.com/abc", ["supercuts.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://europeanwaxcenter.com/abc", ["europeanwaxcenter.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://drybar.com/abc", ["drybar.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.ulta.com/abc", ["app.ulta.com"])).toThrow(/blocked host/); expect(assertSendableUrl("https://evilulta.com/abc", ["evilulta.com"])).toBe("https://evilulta.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
    expect(() => assertSendableUrl("https://ulta.com./abc", ["ulta.com."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/);
    expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q");
  });
});
