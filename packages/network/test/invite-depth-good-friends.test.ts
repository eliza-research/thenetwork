import { describe, expect, test } from "vitest";
import { inviteVouchEvidence } from "../src/invitation.ts";

describe("inviteVouchEvidence good friends depth", () => {
  test("a stated good/old/longtime friendship with a duration is evidence", () => {
    expect(inviteVouchEvidence("We've been good friends for 5 years")).toEqual({ durationMonths: 60, depth: "well" });
    expect(inviteVouchEvidence("old friends, known her 3 years")).toEqual({ durationMonths: 36, depth: "well" });
    expect(inviteVouchEvidence("longtime friends for 2 years")).toEqual({ durationMonths: 24, depth: "well" });
    expect(inviteVouchEvidence("met once, 5 years ago")).toEqual({ durationMonths: 60, depth: "met_once" });
  });
});
