import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-homeservices", () => {
  test("notify-sendable-shorteners-homeservices", () => {
    expect(() => assertSendableUrl("https://angi.com/abc", ["angi.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://thumbtack.com/abc", ["thumbtack.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://taskrabbit.com/abc", ["taskrabbit.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://handy.com/abc", ["handy.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://takl.com/abc", ["takl.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://porch.com/abc", ["porch.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://houzz.com/abc", ["houzz.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://bark.com/abc", ["bark.com"])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://app.angi.com/abc", ["app.angi.com"])).toThrow(/blocked host/);
    expect(assertSendableUrl("https://evilangi.com/abc", ["evilangi.com"])).toBe("https://evilangi.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
