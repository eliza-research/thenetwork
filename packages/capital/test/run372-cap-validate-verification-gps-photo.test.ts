import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-verification-gps-photo", () => {
  test("cap-validate-verification-gps-photo", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "plan_attended", member: "a", planId: "p1", counterparts: ["b"], verifiedBy: ["gps"], origin: "engine", publicVenue: true })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e2", t: 1, type: "plan_attended", member: "a", planId: "p2", counterparts: ["b"], verifiedBy: ["photo"], origin: "engine", publicVenue: true })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e3", t: 1, type: "plan_attended", member: "a", planId: "p3", counterparts: ["b"], verifiedBy: ["bogus"], origin: "engine", publicVenue: true })).toBeDefined();
  });
});
