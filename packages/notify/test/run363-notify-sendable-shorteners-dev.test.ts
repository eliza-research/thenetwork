import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-dev", () => {
  test("notify-sendable-shorteners-dev", () => {
    expect(() => assertSendableUrl("https://git.io/abc", ["git.io"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://gg.gg/abc", ["gg.gg"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://t.ly/abc", ["t.ly"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://x.co/abc", ["x.co"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://dub.sh/abc", ["dub.sh"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://da.gd/abc", ["da.gd"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://t2m.io/abc", ["t2m.io"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://short.io/abc", ["short.io"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
