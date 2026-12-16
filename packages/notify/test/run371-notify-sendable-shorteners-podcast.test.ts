import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-podcast", () => {
  test("notify-sendable-shorteners-podcast", () => {
    expect(() => assertSendableUrl("https://anchor.fm/abc", ["anchor.fm"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://pod.link/abc", ["pod.link"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://pods.link/abc", ["pods.link"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://podfollow.com/abc", ["podfollow.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://podchaser.com/abc", ["podchaser.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://listennotes.com/abc", ["listennotes.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://player.fm/abc", ["player.fm"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://poddog.com/abc", ["poddog.com"])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://app.anchor.fm/abc", ["app.anchor.fm"])).toThrow(/blocked host/);
    expect(assertSendableUrl("https://evilanchor.fm/abc", ["evilanchor.fm"])).toBe("https://evilanchor.fm/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
