import { describe, expect, test } from "vitest";
import { inviteVouchEvidence } from "../src/invitation.ts";

describe("inviteVouchEvidence besties and inseparable depth", () => {
  test("reads besties, bestie and inseparable as knowing them well", () => {
    expect(inviteVouchEvidence("We're besties, known 3 years")).toEqual({ durationMonths: 36, depth: "well" });
    expect(inviteVouchEvidence("She's my bestie, known her 2 years")).toEqual({ durationMonths: 24, depth: "well" });
    expect(inviteVouchEvidence("We're inseparable, known 5 years")).toEqual({ durationMonths: 60, depth: "well" });
    expect(inviteVouchEvidence("We're close, known 3 years")).toEqual({ durationMonths: 36, depth: "well" });
  });

  test("a negated besties or inseparable reads as somewhat, not well", () => {
    expect(inviteVouchEvidence("We're not besties, known 3 years")).toEqual({ durationMonths: 36, depth: "somewhat" });
    expect(inviteVouchEvidence("We're not inseparable, known 3 years")).toEqual({ durationMonths: 36, depth: "somewhat" });
    expect(inviteVouchEvidence("Hardly besties, known 3 years")).toEqual({ durationMonths: 36, depth: "somewhat" });
  });
});
