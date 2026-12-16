import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-language", () => {
  test("notify-sendable-blocked-language", () => {
    expect(() => assertSendableUrl("https://babbel.com/abc", ["babbel.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://rosettastone.com/abc", ["rosettastone.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://busuu.com/abc", ["busuu.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://memrise.com/abc", ["memrise.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://pimsleur.com/abc", ["pimsleur.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://italki.com/abc", ["italki.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://preply.com/abc", ["preply.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://lingoda.com/abc", ["lingoda.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.babbel.com/abc", ["app.babbel.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://babbel.com./abc", ["babbel.com."])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/); expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q"); expect(assertSendableUrl("https://evilbabbel.com/abc", ["evilbabbel.com"])).toBe("https://evilbabbel.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
