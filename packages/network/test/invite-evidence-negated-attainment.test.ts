import { describe, expect, test } from "vitest";
import { memberInviteVouchWeak } from "../../core/src/generated/memberInvitation.ts";
import { inviteVouchEvidence } from "../src/invitation.ts";

describe("inviteVouchEvidence lowers negated-attainment durations (#29752)", () => {
  test.each([
    "nowhere near a month, close",
    "nowhere close to a month, close",
    "not anywhere near a month, close",
    "it hasn't been a month, close",
    "it hasn’t even been a month, close",
    "it has not been a month, close",
    "we haven't hit a month, close",
    "we haven't reached a month, close",
    "we have not yet reached a month, close",
    "yet to reach a month, close",
    "yet to hit a month, close",
    "yet to even reach a month, close",
    "never reached a month, close",
  ])("records below a month and triggers weak-vouch hold: %s", body => {
    const evidence = inviteVouchEvidence(body);
    expect(evidence).toEqual({ durationMonths: 0, depth: "well" });
    expect(memberInviteVouchWeak(evidence!.durationMonths, evidence!.depth)).toBe(true);
  });

  test("records larger negated-attainment units one month below their stated amount", () => {
    expect(inviteVouchEvidence("nowhere near a year, close")).toEqual({ durationMonths: 11, depth: "well" });
    expect(inviteVouchEvidence("we haven't reached a year, close")).toEqual({ durationMonths: 11, depth: "well" });
    expect(inviteVouchEvidence("it hasn't been two months, close")).toEqual({ durationMonths: 1, depth: "well" });
  });

  test.each([
    ["a month, close", 1],
    ["more than a month, close", 1],
    ["we have reached a month, close", 1],
    ["it has been a month, close", 1],
    ["we've hit a month, close", 1],
    ["not less than a month, close", 1],
    ["it isn't under a year, close", 12],
    ["it hasn't been more than a month, close", 1],
  ] as const)("keeps plain, attained, and non-strict forms unlowered: %s", (body, months) => {
    expect(inviteVouchEvidence(body)).toEqual({ durationMonths: months, depth: "well" });
  });
});
