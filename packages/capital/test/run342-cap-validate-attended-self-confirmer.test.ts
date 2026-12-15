import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-attended-self-confirmer", () => {
  test("cap-validate-attended-self-confirmer", () => {
    const base = { id: "e1", t: 1, type: "plan_attended", member: "m1", planId: "p1", counterparts: ["m2"], verifiedBy: ["counterpart"], origin: "member", publicVenue: true };
    expect(validateCapitalEvent({ ...base, confirmers: ["m1"] })).toContain("confirmers");
    expect(validateCapitalEvent({ ...base, confirmers: ["m2"] })).toBeUndefined();
  });
});
