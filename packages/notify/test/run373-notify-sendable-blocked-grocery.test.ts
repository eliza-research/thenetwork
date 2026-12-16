import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-blocked-grocery", () => {
  test("notify-sendable-blocked-grocery", () => {
    expect(() => assertSendableUrl("https://instacart.com/abc", ["instacart.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://kroger.com/abc", ["kroger.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://safeway.com/abc", ["safeway.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://albertsons.com/abc", ["albertsons.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://publix.com/abc", ["publix.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://heb.com/abc", ["heb.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://wegmans.com/abc", ["wegmans.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://aldi.us/abc", ["aldi.us"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://app.instacart.com/abc", ["app.instacart.com"])).toThrow(/blocked host/); expect(assertSendableUrl("https://evilinstacart.com/abc", ["evilinstacart.com"])).toBe("https://evilinstacart.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
    expect(() => assertSendableUrl("https://instacart.com./abc", ["instacart.com."])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://bit.ly./abc", ["bit.ly."])).toThrow(/public shortener/);
    expect(assertSendableUrl("https://ntwrk.party./t/T-7F3K9Q")).toBe("https://ntwrk.party./t/T-7F3K9Q");
  });
});
