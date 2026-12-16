import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-realestate", () => {
  test("notify-sendable-shorteners-realestate", () => {
    expect(() => assertSendableUrl("https://zillow.com/abc", ["zillow.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://redfin.com/abc", ["redfin.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://realtor.com/abc", ["realtor.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://apartments.com/abc", ["apartments.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://trulia.com/abc", ["trulia.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://zumper.com/abc", ["zumper.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://hotpads.com/abc", ["hotpads.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://loopnet.com/abc", ["loopnet.com"])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://app.zillow.com/abc", ["app.zillow.com"])).toThrow(/blocked host/);
    expect(assertSendableUrl("https://evilzillow.com/abc", ["evilzillow.com"])).toBe("https://evilzillow.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
