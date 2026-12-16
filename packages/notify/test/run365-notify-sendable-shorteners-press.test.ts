import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-press", () => {
  test("notify-sendable-shorteners-press", () => {
    expect(() => assertSendableUrl("https://nyp.st/abc", ["nyp.st"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://cbsn.ws/abc", ["cbsn.ws"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://fxn.ws/abc", ["fxn.ws"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://thr.cm/abc", ["thr.cm"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://tcrn.ch/abc", ["tcrn.ch"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://redf.in/abc", ["redf.in"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://amzn.eu/abc", ["amzn.eu"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://sky.news/abc", ["sky.news"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
