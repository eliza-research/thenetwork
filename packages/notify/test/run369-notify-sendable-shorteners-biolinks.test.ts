import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-biolinks", () => {
  test("notify-sendable-shorteners-biolinks", () => {
    expect(() => assertSendableUrl("https://milkshake.app/abc", ["milkshake.app"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://shorby.com/abc", ["shorby.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://linkin.bio/abc", ["linkin.bio"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://bio.site/abc", ["bio.site"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://linkpop.com/abc", ["linkpop.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://start.page/abc", ["start.page"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://about.me/abc", ["about.me"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://linkbio.co/abc", ["linkbio.co"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
