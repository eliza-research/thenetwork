import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-media", () => {
  test("notify-sendable-shorteners-media", () => {
    { expect(() => assertSendableUrl("https://youtu.be/abc", ["youtu.be"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://spoti.fi/abc", ["spoti.fi"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://nyti.ms/abc", ["nyti.ms"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://wapo.st/abc", ["wapo.st"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://econ.st/abc", ["econ.st"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://huffp.st/abc", ["huffp.st"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://fb.watch/abc", ["fb.watch"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://amzn.eu/abc", ["amzn.eu"])).toThrow(/shortener/); }
    { expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q"); }
  });
});
