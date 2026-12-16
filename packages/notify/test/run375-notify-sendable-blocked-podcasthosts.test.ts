import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-podcasthosts", () => {
  test("notify-sendable-blocked-podcasthosts", () => {
    expect(() => assertSendableUrl("https://podbean.com/abc", ["podbean.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://buzzsprout.com/abc", ["buzzsprout.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://transistor.fm/abc", ["transistor.fm"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://captivate.fm/abc", ["captivate.fm"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://simplecast.com/abc", ["simplecast.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://libsyn.com/abc", ["libsyn.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://spreaker.com/abc", ["spreaker.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://rss.com/abc", ["rss.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.podbean.com/abc", ["app.podbean.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://podbean.com./abc", ["podbean.com."])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/); expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q"); expect(assertSendableUrl("https://evilpodbean.com/abc", ["evilpodbean.com"])).toBe("https://evilpodbean.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
