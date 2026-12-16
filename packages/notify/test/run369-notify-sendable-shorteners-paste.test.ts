import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-paste", () => {
  test("notify-sendable-shorteners-paste", () => {
    expect(() => assertSendableUrl("https://pastebin.com/abc", ["pastebin.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://hastebin.com/abc", ["hastebin.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://rentry.co/abc", ["rentry.co"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://dpaste.org/abc", ["dpaste.org"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://paste.ee/abc", ["paste.ee"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://ghostbin.com/abc", ["ghostbin.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://ix.io/abc", ["ix.io"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://sprunge.us/abc", ["sprunge.us"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
