import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-social", () => {
  test("notify-sendable-blocked-social", () => {
    expect(() => assertSendableUrl("https://instagram.com/abc", ["instagram.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://snapchat.com/abc", ["snapchat.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://reddit.com/abc", ["reddit.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://pinterest.com/abc", ["pinterest.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://threads.net/abc", ["threads.net"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://mastodon.social/abc", ["mastodon.social"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bsky.app/abc", ["bsky.app"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://discord.com/abc", ["discord.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.instagram.com/abc", ["app.instagram.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://instagram.com./abc", ["instagram.com."])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/); expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q"); expect(assertSendableUrl("https://evilinstagram.com/abc", ["evilinstagram.com"])).toBe("https://evilinstagram.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
