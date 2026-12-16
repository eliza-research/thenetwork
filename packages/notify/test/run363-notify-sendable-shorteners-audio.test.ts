import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-audio", () => {
  test("notify-sendable-shorteners-audio", () => {
    expect(() => assertSendableUrl("https://dai.ly/abc", ["dai.ly"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://snd.sc/abc", ["snd.sc"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://dzr.page/abc", ["dzr.page"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://pod.link/abc", ["pod.link"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://lnk.to/abc", ["lnk.to"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://ffm.to/abc", ["ffm.to"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://orcd.co/abc", ["orcd.co"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://smarturl.it/abc", ["smarturl.it"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
