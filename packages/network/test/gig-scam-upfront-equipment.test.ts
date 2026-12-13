import { describe, expect, test } from "vitest";
import { detectGigScam } from "../src/gigs.ts";

describe("gig scam upfront equipment", () => {
  test("upfront-equipment and check-wire-back forms flag", () => {
    expect(detectGigScam("pay upfront for your equipment, we reimburse later")).toBe(true);
    expect(detectGigScam("cash the check and wire back the rest")).toBe(true);
    expect(detectGigScam("equipment provided, paid weekly")).toBe(false);
  });
});
