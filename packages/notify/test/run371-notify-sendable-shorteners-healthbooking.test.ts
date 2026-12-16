import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-sendable-shorteners-healthbooking", () => {
  test("notify-sendable-shorteners-healthbooking", () => {
    expect(() => assertSendableUrl("https://zocdoc.com/abc", ["zocdoc.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://patientfusion.com/abc", ["patientfusion.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://kyruus.com/abc", ["kyruus.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://doctor.com/abc", ["doctor.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://healthgrades.com/abc", ["healthgrades.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://vitals.com/abc", ["vitals.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://webmd.com/abc", ["webmd.com"])).toThrow(/shortener/); expect(() => assertSendableUrl("https://goodrx.com/abc", ["goodrx.com"])).toThrow(/shortener/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-7F3K9Q")).toBe("https://ntwrk.party/t/T-7F3K9Q");
  });
});
