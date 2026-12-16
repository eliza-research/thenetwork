import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-musicstream", () => {
  test("notify-sendable-shorteners-musicstream", () => {
    expect(() => assertSendableUrl("https://bandcamp.com/abc", ["bandcamp.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://soundcloud.com/abc", ["soundcloud.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://open.spotify.com/abc", ["open.spotify.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://music.apple.com/abc", ["music.apple.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://deezer.com/abc", ["deezer.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://tidal.com/abc", ["tidal.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://audiomack.com/abc", ["audiomack.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://napster.com/abc", ["napster.com"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
