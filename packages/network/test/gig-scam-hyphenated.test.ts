import { describe, expect, test } from "vitest";
import { detectGigScam } from "../src/gigs.ts";

describe("detectGigScam hyphenated phrases", () => {
  test("hyphenated scam phrases read like the spaced forms", () => {
    expect(detectGigScam("wire-transfer the fee to start")).toBe(true);
    expect(detectGigScam("paid via western-union only")).toBe(true);
    expect(detectGigScam("buy gift-cards for the client")).toBe(true);
    expect(detectGigScam("child-care gig, evenings")).toBe(true);
    expect(detectGigScam("wire transfer the fee to start")).toBe(true);
  });

  test("ordinary gig text is not flagged", () => {
    expect(detectGigScam("photographer for a birthday, paid in cash")).toBe(false);
    expect(detectGigScam("selling gift cards I no longer need")).toBe(false);
  });
});
