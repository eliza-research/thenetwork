import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-devlinks", () => {
  test("notify-sendable-shorteners-devlinks", () => {
    expect(() => assertSendableUrl("https://git.new/abc", ["git.new"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://repl.co/abc", ["repl.co"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://js.do/abc", ["js.do"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://shrtlnk.dev/abc", ["shrtlnk.dev"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://lnk.sh/abc", ["lnk.sh"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://code.new/abc", ["code.new"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://repo.new/abc", ["repo.new"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://glitch.me/abc", ["glitch.me"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
