import { describe, expect, test } from "vitest";
import { inviteVouchEvidence } from "../src/invitation";

describe("inviteVouchEvidence close to a duration", () => {
  test("close to a duration does not state a depth", () => {
    expect(inviteVouchEvidence("known her close to 2 years")).toBeUndefined();
    expect(inviteVouchEvidence("known her close to two years")).toBeUndefined();
  });

  test("close to a duration is approaching, not yet that long", () => {
    expect(inviteVouchEvidence("known her well, close to 2 years")).toEqual({
      durationMonths: 23,
      depth: "well",
    });
    expect(
      inviteVouchEvidence("we are close, known her close to 2 years"),
    ).toEqual({ durationMonths: 23, depth: "well" });
  });

  test("close to a person still states a depth", () => {
    expect(inviteVouchEvidence("close to her for 2 years")).toEqual({
      durationMonths: 24,
      depth: "well",
    });
  });
});
