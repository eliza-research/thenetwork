import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-origin-partner-community", () => {
  test("cap-validate-origin-partner-community", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "plan_attended", member: "a", planId: "p1", counterparts: ["b"], verifiedBy: ["checkin"], origin: "partner", publicVenue: true })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e2", t: 1, type: "plan_attended", member: "a", planId: "p2", counterparts: ["b"], verifiedBy: ["checkin"], origin: "community", publicVenue: true })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e3", t: 1, type: "plan_attended", member: "a", planId: "p3", counterparts: ["b"], verifiedBy: ["checkin"], origin: "bogus", publicVenue: true })).toBeDefined();
  });
});
