import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-origin-referral", () => {
  test("cap-validate-origin-referral", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "plan_attended", member: "a", planId: "p1", counterparts: ["b"], verifiedBy: ["checkin"], origin: "referral", publicVenue: true })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e2", t: 1, type: "plan_attended", member: "a", planId: "p2", counterparts: ["b"], verifiedBy: ["checkin"], origin: "invite", publicVenue: true })).toBeUndefined();
  });
});
