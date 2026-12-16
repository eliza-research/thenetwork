import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-adlinks", () => {
  test("notify-sendable-shorteners-adlinks", () => {
    expect(() => assertSendableUrl("https://adf.ly/abc", ["adf.ly"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://ouo.io/abc", ["ouo.io"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://exe.io/abc", ["exe.io"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://short.gy/abc", ["short.gy"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://tiny.one/abc", ["tiny.one"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://spoo.me/abc", ["spoo.me"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://tny.im/abc", ["tny.im"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://x.gd/abc", ["x.gd"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
    expect(() => assertSendableUrl("https://rb.gy/abc", ["rb.gy"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://v.gd/abc", ["v.gd"])).toThrow(/shortener/);
  });
});
