import { describe, expect, test } from "vitest";
import { detectGigScam } from "../src/gigs.ts";

describe("gig scam gift cards", () => {
  test("pay-with and send-a-deposit forms flag", () => {
    expect(detectGigScam("pay with a gift card to start")).toBe(true);
    expect(detectGigScam("send a deposit first")).toBe(true);
    expect(detectGigScam("buy gift cards for the kit")).toBe(true);
    expect(detectGigScam("gift cards welcome as a thank-you")).toBe(false);
  });
});
