import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-healthbooking", () => {
  test("notify-sendable-shorteners-healthbooking", () => {
    expect(() => assertSendableUrl("https://zocdoc.com/abc", ["zocdoc.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://patientfusion.com/abc", ["patientfusion.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://kyruus.com/abc", ["kyruus.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://doctor.com/abc", ["doctor.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://healthgrades.com/abc", ["healthgrades.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://vitals.com/abc", ["vitals.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://webmd.com/abc", ["webmd.com"])).toThrow(/blocked host/); expect(() => assertSendableUrl("https://goodrx.com/abc", ["goodrx.com"])).toThrow(/blocked host/);
    expect(() => assertSendableUrl("https://app.zocdoc.com/abc", ["app.zocdoc.com"])).toThrow(/blocked host/);
    expect(assertSendableUrl("https://evilzocdoc.com/abc", ["evilzocdoc.com"])).toBe("https://evilzocdoc.com/abc");
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
