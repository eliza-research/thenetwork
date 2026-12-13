import { describe, expect, test } from "vitest";
import { detectGigScam, gigFilledTarget, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig scam deposit to secure", () => {
  test("gig scam deposit to secure", () => {
    expect(detectGigScam("Pay a deposit to secure your spot")).toBe(true);
    expect(detectGigScam("Wire transfer only")).toBe(true);
  });
});
