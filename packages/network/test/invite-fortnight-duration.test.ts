import { describe, expect, test } from "vitest";
import { inviteVouchEvidence } from "../src/invitation.ts";

describe("inviteVouchEvidence fortnight durations", () => {
  test("reads a fortnight as fourteen days of duration", () => {
    expect(inviteVouchEvidence("Known her three fortnights, we're close")).toEqual({ durationMonths: 1, depth: "well" });
    expect(inviteVouchEvidence("Known him six fortnights, we're close")).toEqual({ durationMonths: 2, depth: "well" });
    expect(inviteVouchEvidence("Known her three weeks, we're close")).toEqual({ durationMonths: 0, depth: "well" });
  });

  test("reads a fortnight tail after a longer duration", () => {
    expect(inviteVouchEvidence("Known her 2 years and 6 fortnights, we're close")).toEqual({ durationMonths: 26, depth: "well" });
  });

  test("fortnightly is a frequency, not a duration", () => {
    expect(inviteVouchEvidence("Known her fortnightly, we're close")).toBeUndefined();
  });
});
