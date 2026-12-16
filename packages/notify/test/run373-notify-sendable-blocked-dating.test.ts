import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-dating", () => {
  test("notify-sendable-blocked-dating", () => {
    expect(() => assertSendableUrl("https://tinder.com/abc", ["tinder.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bumble.com/abc", ["bumble.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://hinge.co/abc", ["hinge.co"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://match.com/abc", ["match.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://okcupid.com/abc", ["okcupid.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://pof.com/abc", ["pof.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://eharmony.com/abc", ["eharmony.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://zoosk.com/abc", ["zoosk.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.tinder.com/abc", ["app.tinder.com"])).toThrow(/blocked host/); expect(assertSendableUrl("https://eviltinder.com/abc", ["eviltinder.com"])).toBe("https://eviltinder.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
    expect(() => assertSendableUrl("https://tinder.com./abc", ["tinder.com."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/);
    expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q");
  });
});
