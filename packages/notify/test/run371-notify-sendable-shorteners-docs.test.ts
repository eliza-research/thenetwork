import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-docs", () => {
  test("notify-sendable-shorteners-docs", () => {
    expect(() => assertSendableUrl("https://notion.so/abc", ["notion.so"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://gitbook.io/abc", ["gitbook.io"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://readme.io/abc", ["readme.io"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://atlassian.net/abc", ["atlassian.net"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://slab.com/abc", ["slab.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://coda.io/abc", ["coda.io"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://airtable.com/abc", ["airtable.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://clickup.com/abc", ["clickup.com"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
