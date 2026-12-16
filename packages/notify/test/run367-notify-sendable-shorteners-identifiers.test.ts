import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-identifiers", () => {
  test("notify-sendable-shorteners-identifiers", () => {
    expect(() => assertSendableUrl("https://w.wiki/abc", ["w.wiki"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://enwp.org/abc", ["enwp.org"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://doi.org/abc", ["doi.org"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://orcid.org/abc", ["orcid.org"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://isni.org/abc", ["isni.org"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://handle.net/abc", ["handle.net"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://purl.org/abc", ["purl.org"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://n2t.net/abc", ["n2t.net"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
