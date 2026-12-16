import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-realestate", () => {
  test("notify-sendable-shorteners-realestate", () => {
    expect(() => assertSendableUrl("https://zillow.com/abc", ["zillow.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://redfin.com/abc", ["redfin.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://realtor.com/abc", ["realtor.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://apartments.com/abc", ["apartments.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://trulia.com/abc", ["trulia.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://zumper.com/abc", ["zumper.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://hotpads.com/abc", ["hotpads.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://loopnet.com/abc", ["loopnet.com"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
