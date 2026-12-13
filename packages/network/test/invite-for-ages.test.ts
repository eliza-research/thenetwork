import { describe, expect, test } from "vitest";
import { inviteVouchEvidence } from "../src/invitation.ts";

describe("invite vouch for ages", () => {
  test("for ages reads as three years with a depth", () => {
    expect(inviteVouchEvidence("I have known her for ages and we are very close")).toEqual({ durationMonths: 36, depth: "well" });
    expect(inviteVouchEvidence("I have known her 2 years and we are very close")?.durationMonths).toBe(24);
    expect(inviteVouchEvidence("I have known her for ages")).toBeUndefined();
  });
});
