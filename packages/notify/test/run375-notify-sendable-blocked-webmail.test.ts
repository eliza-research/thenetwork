import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-webmail", () => {
  test("notify-sendable-blocked-webmail", () => {
    expect(() => assertSendableUrl("https://outlook.com/abc", ["outlook.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://yahoo.com/abc", ["yahoo.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://proton.me/abc", ["proton.me"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://icloud.com/abc", ["icloud.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://aol.com/abc", ["aol.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://gmx.com/abc", ["gmx.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://zoho.com/abc", ["zoho.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://mail.com/abc", ["mail.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.outlook.com/abc", ["app.outlook.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://outlook.com./abc", ["outlook.com."])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/); expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q"); expect(assertSendableUrl("https://eviloutlook.com/abc", ["eviloutlook.com"])).toBe("https://eviloutlook.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
