import { describe, expect, test } from "vitest";
import { detectGigScam } from "../src/gigs.ts";

describe("net-gig-scam-deposit-upfront", () => {
  test("net-gig-scam-deposit-upfront", () => {
    expect(detectGigScam("pay a deposit upfront to start")).toBe(true);
    expect(detectGigScam("send fee upfront please")).toBe(true);
    expect(detectGigScam("pay on delivery")).toBe(false);
  });
});
