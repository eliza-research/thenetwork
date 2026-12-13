import { describe, expect, it } from "vitest";
import { inviteVouchEvidence } from "../src/invitation.ts";

describe("inviteVouchEvidence a little over", () => {
  it("does not read a duration modifier as somewhat depth", () => {
    expect(inviteVouchEvidence("a little over 2 years")).toBeUndefined();
    for (const phrase of [
      "a little over 2 years",
      "a little bit over 2 years",
      "a little more than 2 years",
      "a little under 2 years",
    ]) {
      expect(inviteVouchEvidence("known her " + phrase + ", well")).toEqual({
        durationMonths: 24,
        depth: "well",
      });
    }
  });

  it("still reads a bare a little as somewhat depth", () => {
    expect(inviteVouchEvidence("know her a little, 2 years")).toEqual({
      durationMonths: 24,
      depth: "somewhat",
    });
    expect(inviteVouchEvidence("know her a little bit, 2 years")).toEqual({
      durationMonths: 24,
      depth: "somewhat",
    });
  });
});
