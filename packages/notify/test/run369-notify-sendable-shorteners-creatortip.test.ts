import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-creatortip", () => {
  test("notify-sendable-shorteners-creatortip", () => {
    expect(() => assertSendableUrl("https://venmo.com/abc", ["venmo.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://ko-fi.com/abc", ["ko-fi.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://buymeacoffee.com/abc", ["buymeacoffee.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://liberapay.com/abc", ["liberapay.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://opencollective.com/abc", ["opencollective.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://streamlabs.com/abc", ["streamlabs.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://gumroad.com/abc", ["gumroad.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://tipeeestream.com/abc", ["tipeeestream.com"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
