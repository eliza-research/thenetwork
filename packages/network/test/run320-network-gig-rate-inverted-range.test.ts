import { describe, expect, test } from "vitest";
import { gigRateInRange } from "../src/gigs.ts";

describe("network-gig-rate-inverted-range", () => {
  test("network-gig-rate-inverted-range", () => {
    expect(gigRateInRange({ rateUnit: "fixed", rateMinCents: 5000, rateMaxCents: 1000 } as never)).toBe(false);
    expect(gigRateInRange({ rateUnit: "fixed", rateMinCents: 1000, rateMaxCents: 5000 } as never)).toBe(true);
  });
});
