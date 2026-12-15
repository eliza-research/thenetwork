import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-tinycc", () => {
  test("notify-sendable-shorteners-tinycc", () => {
    { expect(() => assertSendableUrl("https://tiny.cc/abc")).toThrow(/shortener/); expect(() => assertSendableUrl("https://v.gd/abc")).toThrow(/shortener/); expect(() => assertSendableUrl("https://t.ly/abc")).toThrow(/shortener/); }
    { expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q"); }
  });
});
