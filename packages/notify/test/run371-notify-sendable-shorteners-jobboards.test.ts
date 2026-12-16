import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-jobboards", () => {
  test("notify-sendable-shorteners-jobboards", () => {
    expect(() => assertSendableUrl("https://greenhouse.io/abc", ["greenhouse.io"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://lever.co/abc", ["lever.co"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://workable.com/abc", ["workable.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://ashbyhq.com/abc", ["ashbyhq.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://smartrecruiters.com/abc", ["smartrecruiters.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://bamboohr.com/abc", ["bamboohr.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://jobvite.com/abc", ["jobvite.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://icims.com/abc", ["icims.com"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
