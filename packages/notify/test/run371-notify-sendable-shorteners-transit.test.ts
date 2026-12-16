import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-transit", () => {
  test("notify-sendable-shorteners-transit", () => {
    expect(() => assertSendableUrl("https://uber.com/abc", ["uber.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://lyft.com/abc", ["lyft.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://transit.app/abc", ["transit.app"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://citymapper.com/abc", ["citymapper.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://moovit.com/abc", ["moovit.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://rome2rio.com/abc", ["rome2rio.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://omio.com/abc", ["omio.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://trainline.com/abc", ["trainline.com"])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://app.uber.com/abc", ["app.uber.com"])).toThrow(/blocked host/);
    expect(assertSendableUrl("https://eviluber.com/abc", ["eviluber.com"])).toBe("https://eviluber.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
