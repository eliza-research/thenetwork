import { describe, expect, it } from "vitest";
import { inviteVouchEvidence } from "../src/invitation.ts";

describe("invite evidence with spelled hundred durations", () => {
  it("reads hundreds whole, like the digit form", () => {
    expect(inviteVouchEvidence("known her a hundred days, close")).toEqual({ durationMonths: 3, depth: "well" });
    expect(inviteVouchEvidence("known her one hundred months, close")).toEqual({ durationMonths: 100, depth: "well" });
    expect(inviteVouchEvidence("known her one hundred and twenty days, close")).toEqual({ durationMonths: 4, depth: "well" });
    expect(inviteVouchEvidence("known her one hundred twenty-five days, close")).toEqual({ durationMonths: 4, depth: "well" });
    expect(inviteVouchEvidence("known her two hundred weeks, close")).toEqual({ durationMonths: 46, depth: "well" });
  });

  it("still needs a depth statement and does not read a bare plural", () => {
    expect(inviteVouchEvidence("known her a hundred days")).toBeUndefined();
    expect(inviteVouchEvidence("known her hundreds of days, close")).toBeUndefined();
  });
});
