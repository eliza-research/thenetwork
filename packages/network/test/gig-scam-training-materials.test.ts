import { describe, expect, test } from "vitest";
import { detectGigScam } from "../src/gigs.ts";

describe("gig scam training materials", () => {
  test("paying for training materials/training is a scam cue", () => {
    expect(detectGigScam("You pay for training materials before starting")).toBe(true);
    expect(detectGigScam("Applicants pay for the training")).toBe(true);
    expect(detectGigScam("Paid training provided, $30/hr")).toBe(false);
  });
});
