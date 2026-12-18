import { describe, expect, test } from "vitest";
import { inviteVouchEvidence } from "../src/invitation.ts";

describe("inviteVouchEvidence bare quarter", () => {
  test("a bare quarter of a unit reads at a quarter of its length", () => {
    expect(inviteVouchEvidence("quarter of a year, know her well")).toEqual({ durationMonths: 3, depth: "well" });
    expect(inviteVouchEvidence("quarter of a decade, know her well")).toEqual({ durationMonths: 30, depth: "well" });
    expect(inviteVouchEvidence("quarter of a dozen months, close")).toEqual({ durationMonths: 3, depth: "well" });
    expect(inviteVouchEvidence("known her 2 years and quarter of a year, close")).toEqual({ durationMonths: 27, depth: "well" });
  });

  test("the stated-a forms still read the same", () => {
    expect(inviteVouchEvidence("a quarter of a year, know her well")).toEqual({ durationMonths: 3, depth: "well" });
    expect(inviteVouchEvidence("three quarters of a year, know her well")).toEqual({ durationMonths: 9, depth: "well" });
  });
});
