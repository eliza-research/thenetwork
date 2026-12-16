import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-fooddelivery", () => {
  test("notify-sendable-shorteners-fooddelivery", () => {
    expect(() => assertSendableUrl("https://doordash.com/abc", ["doordash.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://ubereats.com/abc", ["ubereats.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://grubhub.com/abc", ["grubhub.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://seamless.com/abc", ["seamless.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://postmates.com/abc", ["postmates.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://caviar.com/abc", ["caviar.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://chownow.com/abc", ["chownow.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://toasttab.com/abc", ["toasttab.com"])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://app.doordash.com/abc", ["app.doordash.com"])).toThrow(/blocked host/);
    expect(assertSendableUrl("https://evildoordash.com/abc", ["evildoordash.com"])).toBe("https://evildoordash.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
