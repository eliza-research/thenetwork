import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-messaging", () => {
  test("notify-sendable-shorteners-messaging", () => {
    expect(() => assertSendableUrl("https://wa.me/abc", ["wa.me"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://t.me/abc", ["t.me"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://m.me/abc", ["m.me"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://discord.gg/abc", ["discord.gg"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://signal.group/abc", ["signal.group"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://dub.co/abc", ["dub.co"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://qr.net/abc", ["qr.net"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://shorte.st/abc", ["shorte.st"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
    expect(() => assertSendableUrl("https://chat.whatsapp.com/AbC123", ["chat.whatsapp.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://telegram.me/abc", ["telegram.me"])).toThrow(/shortener/);
  });
});
