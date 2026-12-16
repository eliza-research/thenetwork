import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-banking", () => {
  test("notify-sendable-blocked-banking", () => {
    expect(() => assertSendableUrl("https://chase.com/abc", ["chase.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bankofamerica.com/abc", ["bankofamerica.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://wellsfargo.com/abc", ["wellsfargo.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://citi.com/abc", ["citi.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://capitalone.com/abc", ["capitalone.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://usbank.com/abc", ["usbank.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://pnc.com/abc", ["pnc.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://truist.com/abc", ["truist.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.chase.com/abc", ["app.chase.com"])).toThrow(/blocked host/); expect(assertSendableUrl("https://evilchase.com/abc", ["evilchase.com"])).toBe("https://evilchase.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
    expect(() => assertSendableUrl("https://chase.com./abc", ["chase.com."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/);
    expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q");
  });
});
