// spec/memberInvitation.md, "Hold weak or unusual invitations for staff":
// a meeting frequency is not how long the inviter has known the invitee.
import { expect, test } from "vitest";
import { inviteVouchEvidence } from "../src/invitation.ts";

test("inviteVouchEvidence does not read a meeting frequency as the vouch duration", () => {
  expect(inviteVouchEvidence("we meet once a week, known her 2 years, close")).toEqual({ durationMonths: 24, depth: "well" });
  expect(inviteVouchEvidence("we talk twice a month, known her 3 years, close")).toEqual({ durationMonths: 36, depth: "well" });
  expect(inviteVouchEvidence("we meet once a year, known her 5 years, close")).toEqual({ durationMonths: 60, depth: "well" });
  expect(inviteVouchEvidence("we talk three times a month, known her 6 months, close")).toEqual({ durationMonths: 6, depth: "well" });
  // A frequency alone states no duration at all.
  expect(inviteVouchEvidence("we meet once a week, close")).toBeUndefined();
  // Controls: a plain short duration and a duration stated before the frequency still read as before.
  expect(inviteVouchEvidence("known her a week, close")).toEqual({ durationMonths: 0, depth: "well" });
  expect(inviteVouchEvidence("known her 2 years, we meet once a week, close")).toEqual({ durationMonths: 24, depth: "well" });
});
