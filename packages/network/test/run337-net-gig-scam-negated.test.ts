import { describe, expect, test } from "vitest";
import { detectGigScam } from "../src/gigs.ts";

describe("net-gig-scam-negated", () => {
  test("net-gig-scam-negated", () => {
    expect(detectGigScam("We never ask for a wire transfer.")).toBe(false);
    expect(detectGigScam("No gift cards, cash only.")).toBe(false);
    expect(detectGigScam("Send a wire transfer to start.")).toBe(true);
    expect(detectGigScam("No experience needed, wire transfer required.")).toBe(true);
  });
});
