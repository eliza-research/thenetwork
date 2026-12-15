import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-generic", () => {
  test("notify-sendable-shorteners-generic", () => {
    { expect(() => assertSendableUrl("https://bl.ink/abc", ["bl.ink"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://shrtco.de/abc", ["shrtco.de"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://qr.ae/abc", ["qr.ae"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://tr.im/abc", ["tr.im"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://j.mp/abc", ["j.mp"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://bit.do/abc", ["bit.do"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://mcaf.ee/abc", ["mcaf.ee"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://po.st/abc", ["po.st"])).toThrow(/shortener/); }
    { expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q"); }
  });
});
