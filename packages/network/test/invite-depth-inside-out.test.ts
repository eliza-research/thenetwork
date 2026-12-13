import { describe, expect, test } from "vitest";
import { inviteVouchEvidence } from "../src/invitation.ts";

describe("inviteVouchEvidence inside-out depth", () => {
  test("reads knowing them inside out as knowing them well", () => {
    expect(inviteVouchEvidence("Known her 5 years, I know her inside out")).toEqual({ durationMonths: 60, depth: "well" });
    expect(inviteVouchEvidence("Known him 3 years, we know each other inside and out")).toEqual({ durationMonths: 36, depth: "well" });
    expect(inviteVouchEvidence("Known her 4 years, I know her like the back of my hand")).toEqual({ durationMonths: 48, depth: "well" });
  });

  test("a negated inside-out reads as somewhat, not well", () => {
    expect(inviteVouchEvidence("Known her 5 years, I don't know her inside out")).toEqual({ durationMonths: 60, depth: "somewhat" });
  });

  test("inside out about a place, or with no duration, is not depth evidence", () => {
    expect(inviteVouchEvidence("Known her 5 years, I know the city inside out")).toBeUndefined();
    expect(inviteVouchEvidence("I know her inside out")).toBeUndefined();
  });
});
