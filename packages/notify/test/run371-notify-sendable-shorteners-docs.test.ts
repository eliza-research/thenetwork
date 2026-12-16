import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-docs", () => {
  test("notify-sendable-shorteners-docs", () => {
    expect(() => assertSendableUrl("https://notion.so/abc", ["notion.so"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://gitbook.io/abc", ["gitbook.io"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://readme.io/abc", ["readme.io"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://atlassian.net/abc", ["atlassian.net"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://slab.com/abc", ["slab.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://coda.io/abc", ["coda.io"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://airtable.com/abc", ["airtable.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://clickup.com/abc", ["clickup.com"])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://app.notion.so/abc", ["app.notion.so"])).toThrow(/blocked host/);
    expect(assertSendableUrl("https://evilnotion.so/abc", ["evilnotion.so"])).toBe("https://evilnotion.so/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
