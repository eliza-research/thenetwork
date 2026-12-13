import { describe, expect, test } from "vitest";
import { detectGigScam } from "../src/gigs.ts";

describe("gig scam zelle only", () => {
  test("paying via a payment app only is a scam cue", () => {
    expect(detectGigScam("Pay via Zelle only")).toBe(true);
    expect(detectGigScam("Payment via Cash App only")).toBe(true);
    expect(detectGigScam("Paid weekly by direct deposit, $30/hr")).toBe(false);
  });
});
