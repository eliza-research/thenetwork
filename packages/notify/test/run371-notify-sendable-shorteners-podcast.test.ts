import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-podcast", () => {
  test("notify-sendable-shorteners-podcast", () => {
    expect(() => assertSendableUrl("https://anchor.fm/abc", ["anchor.fm"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://pod.link/abc", ["pod.link"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://pods.link/abc", ["pods.link"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://podfollow.com/abc", ["podfollow.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://podchaser.com/abc", ["podchaser.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://listennotes.com/abc", ["listennotes.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://player.fm/abc", ["player.fm"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://poddog.com/abc", ["poddog.com"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
