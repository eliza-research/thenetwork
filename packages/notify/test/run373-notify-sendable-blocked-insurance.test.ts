import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-insurance", () => {
  test("notify-sendable-blocked-insurance", () => {
    expect(() => assertSendableUrl("https://geico.com/abc", ["geico.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://progressive.com/abc", ["progressive.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://statefarm.com/abc", ["statefarm.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://allstate.com/abc", ["allstate.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://usaa.com/abc", ["usaa.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://libertymutual.com/abc", ["libertymutual.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://farmers.com/abc", ["farmers.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://nationwide.com/abc", ["nationwide.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.geico.com/abc", ["app.geico.com"])).toThrow(/blocked host/); expect(assertSendableUrl("https://evilgeico.com/abc", ["evilgeico.com"])).toBe("https://evilgeico.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
    expect(() => assertSendableUrl("https://geico.com./abc", ["geico.com."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/);
    expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q");
  });
});
