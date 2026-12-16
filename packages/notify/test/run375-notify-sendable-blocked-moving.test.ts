import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-moving", () => {
  test("notify-sendable-blocked-moving", () => {
    expect(() => assertSendableUrl("https://uhaul.com/abc", ["uhaul.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://pensketruckrental.com/abc", ["pensketruckrental.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://budgettruck.com/abc", ["budgettruck.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://pods.com/abc", ["pods.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://upack.com/abc", ["upack.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://movinghelp.com/abc", ["movinghelp.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bellhop.com/abc", ["bellhop.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://dolly.com/abc", ["dolly.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.uhaul.com/abc", ["app.uhaul.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://uhaul.com./abc", ["uhaul.com."])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/); expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q"); expect(assertSendableUrl("https://eviluhaul.com/abc", ["eviluhaul.com"])).toBe("https://eviluhaul.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
