import { describe, expect, it } from "vitest";
import { inviteVouchEvidence } from "../src/invitation.ts";

describe("invite evidence stated as not yet reaching its amount", () => {
  it("reads negated attainment below the stated amount", () => {
    expect(inviteVouchEvidence("nowhere near a month, close")).toEqual({ durationMonths: 0, depth: "well" });
    expect(inviteVouchEvidence("nowhere close to a month, close")).toEqual({ durationMonths: 0, depth: "well" });
    expect(inviteVouchEvidence("it hasn't been a month, close")).toEqual({ durationMonths: 0, depth: "well" });
    expect(inviteVouchEvidence("it has not been a month, close")).toEqual({ durationMonths: 0, depth: "well" });
    expect(inviteVouchEvidence("we haven't hit a month, close")).toEqual({ durationMonths: 0, depth: "well" });
    expect(inviteVouchEvidence("we haven't reached a month, close")).toEqual({ durationMonths: 0, depth: "well" });
    expect(inviteVouchEvidence("yet to reach a month, close")).toEqual({ durationMonths: 0, depth: "well" });
    expect(inviteVouchEvidence("nowhere near a year, close")).toEqual({ durationMonths: 11, depth: "well" });
  });

  it("keeps attained and plain durations at their amount", () => {
    expect(inviteVouchEvidence("a month, close")).toEqual({ durationMonths: 1, depth: "well" });
    expect(inviteVouchEvidence("more than a month, close")).toEqual({ durationMonths: 1, depth: "well" });
    expect(inviteVouchEvidence("we have reached a month, close")).toEqual({ durationMonths: 1, depth: "well" });
    expect(inviteVouchEvidence("it has been a month, close")).toEqual({ durationMonths: 1, depth: "well" });
    expect(inviteVouchEvidence("near a month, close")).toEqual({ durationMonths: 1, depth: "well" });
    expect(inviteVouchEvidence("less than a month, close")).toEqual({ durationMonths: 0, depth: "well" });
  });
});
