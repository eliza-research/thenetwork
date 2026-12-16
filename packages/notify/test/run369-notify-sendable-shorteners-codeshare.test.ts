import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-codeshare", () => {
  test("notify-sendable-shorteners-codeshare", () => {
    expect(() => assertSendableUrl("https://codepen.io/abc", ["codepen.io"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://jsfiddle.net/abc", ["jsfiddle.net"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://codesandbox.io/abc", ["codesandbox.io"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://stackblitz.com/abc", ["stackblitz.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://replit.com/abc", ["replit.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://glitch.com/abc", ["glitch.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://observablehq.com/abc", ["observablehq.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://jsbin.com/abc", ["jsbin.com"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
