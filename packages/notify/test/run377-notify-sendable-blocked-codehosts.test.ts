import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-codehosts", () => {
  test("notify-sendable-blocked-codehosts", () => {
    expect(() => assertSendableUrl("https://bitbucket.org/abc", ["bitbucket.org"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://stackoverflow.com/abc", ["stackoverflow.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://npmjs.com/abc", ["npmjs.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://pypi.org/abc", ["pypi.org"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://docker.com/abc", ["docker.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://kubernetes.io/abc", ["kubernetes.io"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://codeberg.org/abc", ["codeberg.org"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://sourceforge.net/abc", ["sourceforge.net"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.bitbucket.org/abc", ["app.bitbucket.org"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bitbucket.org./abc", ["bitbucket.org."])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/); expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q"); expect(assertSendableUrl("https://evilbitbucket.org/abc", ["evilbitbucket.org"])).toBe("https://evilbitbucket.org/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
    expect(() => assertSendableUrl("https://bitbucket.org../abc", ["bitbucket.org.."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://app.bitbucket.org../abc", ["app.bitbucket.org.."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://bit.ly../abc", ["bit.ly.."])).toThrow(/public shortener/);
  });
});
