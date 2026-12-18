import { describe, expect, it } from "vitest";
import { inviteVouchEvidence } from "../src/invitation.ts";

describe("invite vouch compound duration without and", () => {
  it("reads both parts of a compound duration stated without and", () => {
    expect(inviteVouchEvidence("I've known her 2 years 3 months, we are close")).toEqual({ durationMonths: 27, depth: "well" });
    expect(inviteVouchEvidence("I've known her two years three months, we are close")).toEqual({ durationMonths: 27, depth: "well" });
    expect(inviteVouchEvidence("I've known her 1 year, 6 months, we are close")).toEqual({ durationMonths: 18, depth: "well" });
  });

  it("reads both parts of a dash-separated compound duration", () => {
    expect(inviteVouchEvidence("I've known her 2 years – 3 months, we are close")).toEqual({ durationMonths: 27, depth: "well" });
    expect(inviteVouchEvidence("I've known her 2 years - 3 months, we are close")).toEqual({ durationMonths: 27, depth: "well" });
    expect(inviteVouchEvidence("I've known her 2 years — 3 months, we are close")).toEqual({ durationMonths: 27, depth: "well" });
    expect(inviteVouchEvidence("I've known her 2 years 3-months, we are close")).toEqual({ durationMonths: 27, depth: "well" });
    expect(inviteVouchEvidence("I've known her 2 years – 3 months ago we met in person, we are close")).toEqual({ durationMonths: 24, depth: "well" });
  });

  it("still reads the and form and the single-unit form", () => {
    expect(inviteVouchEvidence("I've known her 2 years and 3 months, we are close")).toEqual({ durationMonths: 27, depth: "well" });
    expect(inviteVouchEvidence("I've known her 2 years, we are close")).toEqual({ durationMonths: 24, depth: "well" });
  });

  it("does not add a later point in time as a second duration part", () => {
    expect(inviteVouchEvidence("I've known her 2 years, 3 months ago we met in person, we are close")).toEqual({ durationMonths: 24, depth: "well" });
  });
});
