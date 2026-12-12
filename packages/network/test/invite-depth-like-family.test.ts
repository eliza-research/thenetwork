import { describe, expect, test } from "vitest";
import { inviteVouchEvidence } from "../src/invitation.ts";

describe("inviteVouchEvidence like-family depth", () => {
  test("reads like family, ride or die, and joined at the hip as knowing them well", () => {
    expect(inviteVouchEvidence("Known her 5 years, she's like family")).toEqual({ durationMonths: 60, depth: "well" });
    expect(inviteVouchEvidence("Known him 3 years, we're ride or die")).toEqual({ durationMonths: 36, depth: "well" });
    expect(inviteVouchEvidence("Known her 4 years, thick as thieves")).toEqual({ durationMonths: 48, depth: "well" });
    expect(inviteVouchEvidence("Known him 2 years, joined at the hip")).toEqual({ durationMonths: 24, depth: "well" });
    expect(inviteVouchEvidence("Known her 6 years, she's like a sister to me")).toEqual({ durationMonths: 72, depth: "well" });
  });

  test("a negated like-family reads as somewhat, not well", () => {
    expect(inviteVouchEvidence("Known her 5 years, not like family")).toEqual({ durationMonths: 60, depth: "somewhat" });
    expect(inviteVouchEvidence("Known him 3 years, hardly ride or die")).toEqual({ durationMonths: 36, depth: "somewhat" });
  });

  test("family alone, with no closeness idiom, is not depth evidence", () => {
    expect(inviteVouchEvidence("Known her 5 years, she's family")).toBeUndefined();
  });
});
