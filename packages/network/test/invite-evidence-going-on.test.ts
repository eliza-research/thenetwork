import { describe, expect, test } from "vitest";
import { inviteVouchEvidence } from "../src/invitation";

describe("inviteVouchEvidence going on a duration", () => {
  test("going on a duration is approaching, not yet that long", () => {
    expect(inviteVouchEvidence("known her well, going on 2 years")).toEqual({
      durationMonths: 23,
      depth: "well",
    });
    expect(
      inviteVouchEvidence("going on two years, known her somewhat"),
    ).toEqual({ durationMonths: 23, depth: "somewhat" });
  });

  test("what is going on does not lower a stated duration", () => {
    expect(
      inviteVouchEvidence("what's going on, known her well for 2 years"),
    ).toEqual({ durationMonths: 24, depth: "well" });
  });
});
