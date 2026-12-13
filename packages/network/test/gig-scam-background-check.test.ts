import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig scam background check", () => {
  test("gig scam background check", () => {
    expect(detectGigScam("Pay for your own background check to start")).toBe(true);
    expect(detectGigScam("Wire transfer only")).toBe(true);
  });
});
