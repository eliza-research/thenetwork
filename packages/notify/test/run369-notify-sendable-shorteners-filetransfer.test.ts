import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-filetransfer", () => {
  test("notify-sendable-shorteners-filetransfer", () => {
    expect(() => assertSendableUrl("https://we.tl/abc", ["we.tl"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://file.io/abc", ["file.io"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://transfer.sh/abc", ["transfer.sh"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://tmpfiles.org/abc", ["tmpfiles.org"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://filebin.net/abc", ["filebin.net"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://sendgb.com/abc", ["sendgb.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://catbox.moe/abc", ["catbox.moe"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://0x0.st/abc", ["0x0.st"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
