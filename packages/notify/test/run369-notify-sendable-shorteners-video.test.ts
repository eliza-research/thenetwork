import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-video", () => {
  test("notify-sendable-shorteners-video", () => {
    expect(() => assertSendableUrl("https://vm.tiktok.com/abc", ["vm.tiktok.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://vt.tiktok.com/abc", ["vt.tiktok.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://clips.twitch.tv/abc", ["clips.twitch.tv"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://streamable.com/abc", ["streamable.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://loom.com/abc", ["loom.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://vidyard.com/abc", ["vidyard.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://odysee.com/abc", ["odysee.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://bitchute.com/abc", ["bitchute.com"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
