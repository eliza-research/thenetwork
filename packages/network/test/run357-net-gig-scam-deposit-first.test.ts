import { describe, expect, test } from "vitest";
import { detectGigScam } from "../src/gigs.ts";

describe("net-gig-scam-deposit-first", () => {
  test("net-gig-scam-deposit-first", () => {
    expect(detectGigScam("send a deposit first to start")).toBe(true);
    expect(detectGigScam("Zelle me first and I will send the kit")).toBe(true);
    expect(detectGigScam("pay for training upfront")).toBe(true);
    expect(detectGigScam("deposit paid on completion")).toBe(false);
  });
});
