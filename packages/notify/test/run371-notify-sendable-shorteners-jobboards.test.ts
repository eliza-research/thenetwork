import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-jobboards", () => {
  test("notify-sendable-shorteners-jobboards", () => {
    expect(() => assertSendableUrl("https://greenhouse.io/abc", ["greenhouse.io"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://lever.co/abc", ["lever.co"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://workable.com/abc", ["workable.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://ashbyhq.com/abc", ["ashbyhq.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://smartrecruiters.com/abc", ["smartrecruiters.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bamboohr.com/abc", ["bamboohr.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://jobvite.com/abc", ["jobvite.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://icims.com/abc", ["icims.com"])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://app.greenhouse.io/abc", ["app.greenhouse.io"])).toThrow(/blocked host/);
    expect(assertSendableUrl("https://evilgreenhouse.io/abc", ["evilgreenhouse.io"])).toBe("https://evilgreenhouse.io/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
