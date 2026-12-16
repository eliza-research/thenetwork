import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-petshops", () => {
  test("notify-sendable-shorteners-petshops", () => {
    expect(() => assertSendableUrl("https://chewy.com/abc", ["chewy.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://petco.com/abc", ["petco.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://petsmart.com/abc", ["petsmart.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://barkbox.com/abc", ["barkbox.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://tryfi.com/abc", ["tryfi.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://whistle.com/abc", ["whistle.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://tractive.com/abc", ["tractive.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://petcube.com/abc", ["petcube.com"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
