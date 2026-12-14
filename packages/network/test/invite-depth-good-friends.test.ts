import { describe, expect, test } from "vitest";
import { inviteVouchEvidence } from "../src/invitation.ts";

describe("inviteVouchEvidence good friends depth", () => {
  test("reads good friends as knowing them well", () => {
    expect(
      inviteVouchEvidence("We're good friends and have known each other for 2 years"),
    ).toEqual({ durationMonths: 24, depth: "well" });
    expect(inviteVouchEvidence("good friends for six months")).toEqual({
      durationMonths: 6,
      depth: "well",
    });
  });
});
