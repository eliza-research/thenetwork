import { describe, expect, test } from "vitest";
import { inviteVouchEvidence } from "../src/invitation.ts";

describe("invite vouch depth chosen family", () => {
  test("chosen family and family-to-me are well depth", () => {
    expect(inviteVouchEvidence("I've known her 3 years and she's chosen family")).toEqual({ durationMonths: 36, depth: "well" });
    expect(inviteVouchEvidence("Known him 2 years, he's family to me")).toEqual({ durationMonths: 24, depth: "well" });
    expect(inviteVouchEvidence("Known her 3 years, close friends")).toEqual({ durationMonths: 36, depth: "well" });
  });
});
