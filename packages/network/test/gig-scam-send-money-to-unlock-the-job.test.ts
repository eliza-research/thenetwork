import { describe, expect, test } from "vitest";
import { detectGigScam, gigCloseTarget, gigFilledTarget, isGigCommand, parseNaturalGigIntent } from "../src/gigs.ts";

describe("gig-scam-send-money-to-unlock-the-job", () => {
  test("gig-scam-send-money-to-unlock-the-job", () => {
    expect(detectGigScam("Send money to unlock the job")).toBe(true);
    expect(detectGigScam("Upfront fee required")).toBe(true);
  });
});
