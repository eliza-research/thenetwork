import { describe, expect, test } from "vitest";
import { detectGigScam, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig scam screen and invisible format characters", () => {
  test("a scam cue split by a zero-width character screens like the plain spelling", () => {
    expect(detectGigScam("wire transfer the deposit first")).toBe(true);
    expect(detectGigScam("wire\u200b transfer the deposit first")).toBe(true);
    expect(detectGigScam("pay an upfront\u2060 fee to start")).toBe(true);
    expect(detectGigScam("whats\u200dapp me for details")).toBe(true);
    expect(detectGigScam("\ufeffsend money first, then we talk")).toBe(true);
  });

  test("ordinary gig text with format characters is not blocked", () => {
    expect(detectGigScam("family\u200d friendly photographer for a weekend shoot")).toBe(false);
    expect(detectGigScam("need a mover in Brooklyn, $40/hr")).toBe(false);
  });

  test("natural gig intent carrying a split scam cue is refused", () => {
    expect(parseNaturalGigIntent("I need to make $500 this weekend")).toBeDefined();
    expect(parseNaturalGigIntent("I need to make $500 this weekend, wire\u200b transfer first")).toBeUndefined();
  });
});
