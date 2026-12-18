import { describe, expect, test } from "vitest";
import { inviteVouchEvidence } from "../src/invitation.ts";

describe("inviteVouchEvidence reads a fortnight duration", () => {
  test("fortnights count as fourteen days each", () => {
    expect(inviteVouchEvidence("I've known her three fortnights and we're close")).toEqual({ durationMonths: 1, depth: "well" });
    expect(inviteVouchEvidence("I've known her 6 fortnights and we're close")).toEqual({ durationMonths: 2, depth: "well" });
    expect(inviteVouchEvidence("I've known her a fortnight and we're close")).toEqual({ durationMonths: 0, depth: "well" });
  });

  test("existing units are unchanged", () => {
    expect(inviteVouchEvidence("I've known her two weeks and we're close")).toEqual({ durationMonths: 0, depth: "well" });
    expect(inviteVouchEvidence("I've known her three months and we're close")).toEqual({ durationMonths: 3, depth: "well" });
  });
});
