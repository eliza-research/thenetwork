import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-linkinbio", () => {
  test("notify-sendable-shorteners-linkinbio", () => {
    expect(() => assertSendableUrl("https://linktr.ee/abc", ["linktr.ee"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://beacons.ai/abc", ["beacons.ai"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://lnk.bio/abc", ["lnk.bio"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://bio.link/abc", ["bio.link"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://solo.to/abc", ["solo.to"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://allmylinks.com/abc", ["allmylinks.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://campsite.bio/abc", ["campsite.bio"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://taplink.cc/abc", ["taplink.cc"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
    expect(() => assertSendableUrl("https://linktr.ee./abc", ["linktr.ee."])).toThrow(/shortener/); expect(() => assertSendableUrl("https://beacons.ai./abc", ["beacons.ai"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://chatgpt.com./x")).toBe("https://chatgpt.com./x");
  });
});
