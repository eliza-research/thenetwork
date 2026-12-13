import { describe, expect, test } from "vitest";
import { detectGigScam } from "../src/gigs.ts";

describe("gig scam own equipment", () => {
  test("buy/purchase your own equipment is a scam cue", () => {
    expect(detectGigScam("You must buy your own equipment first")).toBe(true);
    expect(detectGigScam("Purchase your own equipment to start")).toBe(true);
    expect(detectGigScam("Wire transfer only")).toBe(true);
  });
});
