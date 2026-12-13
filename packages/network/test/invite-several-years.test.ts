import { describe, expect, test } from "vitest";
import { inviteVouchEvidence } from "../src/invitation.ts";

describe("invite vouch vague duration", () => {
  test("several and a few read as three units", () => {
    expect(inviteVouchEvidence("I have known her several years and we are very close")?.durationMonths).toBe(36);
    expect(inviteVouchEvidence("I have known her a few years and we are very close")?.durationMonths).toBe(36);
    expect(inviteVouchEvidence("I have known her a couple years and we are very close")?.durationMonths).toBe(24);
  });
});
