import { describe, expect, test } from "vitest";
import { formatSilentPartnerVenueSwap } from "../src/copy.ts";

describe("net-copy-blank-when-venue", () => {
  test("net-copy-blank-when-venue", () => {
    expect(formatSilentPartnerVenueSwap("", "")).toBe("Quick tweak for our plan: let's do the new spot instead. Still works for you?");
    expect(formatSilentPartnerVenueSwap("Thursday", "the cafe")).toContain("Thursday");
    expect(formatSilentPartnerVenueSwap("Thursday", "the cafe")).toContain("the cafe");
    expect(formatSilentPartnerVenueSwap("\u200b", "\u200b")).toBe("Quick tweak for our plan: let's do the new spot instead. Still works for you?"); expect(formatSilentPartnerVenueSwap("Thursday", "\u2060")).toContain("the new spot");
  });
});
