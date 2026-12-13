import { describe, expect, test } from "vitest";
import { inviteVouchEvidence } from "../src/invitation.ts";

describe("invite vouch since childhood", () => {
  test("since childhood reads as well-known depth", () => {
    expect(inviteVouchEvidence("I have known her 10 years, since childhood")).toEqual({ durationMonths: 120, depth: "well" });
    expect(inviteVouchEvidence("I have known her 10 years, since we were kids")).toEqual({ durationMonths: 120, depth: "well" });
    expect(inviteVouchEvidence("I have known her 10 years")).toBeUndefined();
  });
});
