import { describe, expect, test } from "vitest";
import { detectGigScam } from "../src/gigs.ts";

describe("net-gig-scam-pay-upfront", () => {
  test("net-gig-scam-pay-upfront", () => {
    expect(detectGigScam("pay upfront to start")).toBe(true);
    expect(detectGigScam("send crypto first, then work")).toBe(true);
    expect(detectGigScam("pay a training fee before day one")).toBe(true);
    expect(detectGigScam("weekly pay, direct deposit")).toBe(false);
  });
});
