import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-courses", () => {
  test("notify-sendable-shorteners-courses", () => {
    expect(() => assertSendableUrl("https://coursera.org/abc", ["coursera.org"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://udemy.com/abc", ["udemy.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://edx.org/abc", ["edx.org"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://skillshare.com/abc", ["skillshare.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://masterclass.com/abc", ["masterclass.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://duolingo.com/abc", ["duolingo.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://khanacademy.org/abc", ["khanacademy.org"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://brilliant.org/abc", ["brilliant.org"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
