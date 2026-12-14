import { describe, expect, it } from "vitest";
import { inviteVouchEvidence } from "../src/invitation.ts";

describe("invite evidence with abbreviated duration units", () => {
  it("reads yr/yrs, mo/mos and wk/wks like the spelled units", () => {
    expect(inviteVouchEvidence("2 yrs, well")).toEqual({ durationMonths: 24, depth: "well" });
    expect(inviteVouchEvidence("1 yr, well")).toEqual({ durationMonths: 12, depth: "well" });
    expect(inviteVouchEvidence("6 mos, well")).toEqual({ durationMonths: 6, depth: "well" });
    expect(inviteVouchEvidence("6 mo, well")).toEqual({ durationMonths: 6, depth: "well" });
    expect(inviteVouchEvidence("3 wks, well")).toEqual({ durationMonths: 0, depth: "well" });
    expect(inviteVouchEvidence("2 years, well")).toEqual({ durationMonths: 24, depth: "well" });
  });

  it("still needs a depth statement", () => {
    expect(inviteVouchEvidence("2 yrs")).toBeUndefined();
    expect(inviteVouchEvidence("6 mos")).toBeUndefined();
  });
});
