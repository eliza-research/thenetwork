import { describe, expect, test } from "vitest";
import { inviteVouchEvidence } from "../src/invitation.ts";

describe("invite vouch depth like a sister", () => {
  test("like a sister/brother to me is well depth", () => {
    expect(inviteVouchEvidence("Known her 3 years, she's like a sister to me")).toEqual({ durationMonths: 36, depth: "well" });
    expect(inviteVouchEvidence("Known him 2 years, like a brother to me")).toEqual({ durationMonths: 24, depth: "well" });
    expect(inviteVouchEvidence("Known her 3 years, close friends")).toEqual({ durationMonths: 36, depth: "well" });
  });
});
