import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-musiclinks", () => {
  test("notify-sendable-shorteners-musiclinks", () => {
    expect(() => assertSendableUrl("https://album.link/abc", ["album.link"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://song.link/abc", ["song.link"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://artist.link/abc", ["artist.link"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://fanlink.to/abc", ["fanlink.to"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://linkfire.com/abc", ["linkfire.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://odesli.co/abc", ["odesli.co"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://music.link/abc", ["music.link"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://songwhip.com/abc", ["songwhip.com"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
