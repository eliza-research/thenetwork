import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-news", () => {
  test("notify-sendable-blocked-news", () => {
    expect(() => assertSendableUrl("https://nytimes.com/abc", ["nytimes.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://wsj.com/abc", ["wsj.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://washingtonpost.com/abc", ["washingtonpost.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://cnn.com/abc", ["cnn.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://foxnews.com/abc", ["foxnews.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bbc.com/abc", ["bbc.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://theguardian.com/abc", ["theguardian.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bloomberg.com/abc", ["bloomberg.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.nytimes.com/abc", ["app.nytimes.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://nytimes.com./abc", ["nytimes.com."])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/); expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q"); expect(assertSendableUrl("https://evilnytimes.com/abc", ["evilnytimes.com"])).toBe("https://evilnytimes.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
