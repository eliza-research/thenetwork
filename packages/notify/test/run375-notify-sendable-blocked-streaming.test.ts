import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-streaming", () => {
  test("notify-sendable-blocked-streaming", () => {
    expect(() => assertSendableUrl("https://netflix.com/abc", ["netflix.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://hulu.com/abc", ["hulu.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://disneyplus.com/abc", ["disneyplus.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://max.com/abc", ["max.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://peacocktv.com/abc", ["peacocktv.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://paramountplus.com/abc", ["paramountplus.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://primevideo.com/abc", ["primevideo.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://appletv.com/abc", ["appletv.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.netflix.com/abc", ["app.netflix.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://netflix.com./abc", ["netflix.com."])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/); expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q"); expect(assertSendableUrl("https://evilnetflix.com/abc", ["evilnetflix.com"])).toBe("https://evilnetflix.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
