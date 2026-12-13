import { describe, expect, test } from "vitest";
import { detectGigScam } from "../src/gigs.ts";

describe("gig scam uniform deposit", () => {
  test("uniform/registration/background-check fees are scam cues", () => {
    expect(detectGigScam("uniform deposit required")).toBe(true);
    expect(detectGigScam("pay a registration fee to start")).toBe(true);
    expect(detectGigScam("pay for your own background check")).toBe(true);
    expect(detectGigScam("weekend bartending, $30/hr")).toBe(false);
  });
});
