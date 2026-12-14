import { describe, expect, test } from "vitest";
import { detectGigScam } from "../src/gigs.ts";

describe("net-gig-scam-hyphenated-phrases", () => {
  test("net-gig-scam-hyphenated-phrases", () => {
    expect(detectGigScam("pay by wire-transfer today")).toBe(true); expect(detectGigScam("buy gift-cards for the client")).toBe(true); expect(detectGigScam("upfront_fee required")).toBe(true);
    expect(detectGigScam("help move a sofa on Saturday")).toBe(false); expect(detectGigScam("pay by wire transfer today")).toBe(true);
  });
});
