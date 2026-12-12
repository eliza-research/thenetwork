import { describe, expect, it } from "vitest";
import { inviteVouchEvidence } from "../src/invitation.ts";

describe("invite evidence plus duration", () => {
  it("reads a plus duration at its stated floor", () => {
    expect(inviteVouchEvidence("known her 5+ years, close")).toEqual({ durationMonths: 60, depth: "well" });
    expect(inviteVouchEvidence("known her 10+ months, close")).toEqual({ durationMonths: 10, depth: "well" });
    expect(inviteVouchEvidence("known her 5 years, close")).toEqual({ durationMonths: 60, depth: "well" });
  });

  it("still leaves a vague duration unread", () => {
    expect(inviteVouchEvidence("known her a few years, close")).toBeUndefined();
    expect(inviteVouchEvidence("known her several years, close")).toBeUndefined();
  });
});
