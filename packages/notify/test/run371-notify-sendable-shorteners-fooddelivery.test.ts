import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-fooddelivery", () => {
  test("notify-sendable-shorteners-fooddelivery", () => {
    expect(() => assertSendableUrl("https://doordash.com/abc", ["doordash.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://ubereats.com/abc", ["ubereats.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://grubhub.com/abc", ["grubhub.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://seamless.com/abc", ["seamless.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://postmates.com/abc", ["postmates.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://caviar.com/abc", ["caviar.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://chownow.com/abc", ["chownow.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://toasttab.com/abc", ["toasttab.com"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
