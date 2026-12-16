import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-gaming", () => {
  test("notify-sendable-blocked-gaming", () => {
    expect(() => assertSendableUrl("https://steampowered.com/abc", ["steampowered.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://epicgames.com/abc", ["epicgames.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://xbox.com/abc", ["xbox.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://playstation.com/abc", ["playstation.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://nintendo.com/abc", ["nintendo.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://roblox.com/abc", ["roblox.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://minecraft.net/abc", ["minecraft.net"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://ea.com/abc", ["ea.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.steampowered.com/abc", ["app.steampowered.com"])).toThrow(/blocked host/); expect(assertSendableUrl("https://evilsteampowered.com/abc", ["evilsteampowered.com"])).toBe("https://evilsteampowered.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
    expect(() => assertSendableUrl("https://steampowered.com./abc", ["steampowered.com."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/);
    expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q");
  });
});
