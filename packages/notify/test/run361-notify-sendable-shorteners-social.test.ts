import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-social", () => {
  test("notify-sendable-shorteners-social", () => {
    { expect(() => assertSendableUrl("https://redd.it/abc", ["redd.it"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://flic.kr/abc", ["flic.kr"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://instagr.am/abc", ["instagr.am"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://ht.ly/abc", ["ht.ly"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://u.to/abc", ["u.to"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://vurl.com/abc", ["vurl.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://surl.li/abc", ["surl.li"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://shor.by/abc", ["shor.by"])).toThrow(/shortener/); }
    { expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q"); }
  });
});
