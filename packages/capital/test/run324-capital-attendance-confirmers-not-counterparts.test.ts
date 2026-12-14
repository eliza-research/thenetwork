import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("capital-attendance-confirmers-not-counterparts", () => {
  test("capital-attendance-confirmers-not-counterparts", () => {
    const ev = { id: "e1", t: 1, type: "plan_attended", member: "a", planId: "p1", counterparts: ["b"], verifiedBy: ["counterpart"], origin: "member", publicVenue: true, confirmers: ["outsider"] }; expect(validateCapitalEvent(ev)).toContain("confirmers");
    expect(validateCapitalEvent({ ...ev, confirmers: ["b"] })).toBeUndefined();
  });
});
