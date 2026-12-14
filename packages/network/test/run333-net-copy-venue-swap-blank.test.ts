import { describe, expect, test } from "vitest";
import { formatSilentPartnerVenueSwap } from "../src/copy.ts";

describe("net-copy-venue-swap-blank", () => {
  test("net-copy-venue-swap-blank", () => {
    const text = formatSilentPartnerVenueSwap(" ", ""); expect(text).toContain("your plan"); expect(text).toContain("the backup spot");
    expect(formatSilentPartnerVenueSwap("Saturday", "Cafe Luna")).toContain("Cafe Luna");
  });
});
