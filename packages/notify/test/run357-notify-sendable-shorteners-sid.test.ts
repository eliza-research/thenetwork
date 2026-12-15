import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-sid", () => {
  test("notify-sendable-shorteners-sid", () => {
    { expect(() => assertSendableUrl("https://s.id/abc")).toThrow(/shortener/); expect(() => assertSendableUrl("https://lnkd.in/abc")).toThrow(/shortener/); expect(() => assertSendableUrl("https://trib.al/abc")).toThrow(/shortener/); expect(() => assertSendableUrl("https://dlvr.it/abc")).toThrow(/shortener/); }
    { expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q"); }
  });
});
