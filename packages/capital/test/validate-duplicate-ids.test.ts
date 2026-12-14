import { describe, expect, it } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("validateCapitalEvent duplicate id lists", () => {
  it("refuses the same member twice in one event list", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "fraud_confirmed", members: ["m1", "m1"] })).toBeDefined();
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "value_received", member: "m1", with: ["m2", "m2"] })).toBeDefined();
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "organized", organizer: "m1", planId: "p1", publicVenue: true, recurring: false, attendees: ["m2", "m2"], label: "x" })).toBeDefined();
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "fraud_confirmed", members: ["m1", "m2"] })).toBeUndefined();
  });
  it("refuses the same verification twice", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "plan_attended", member: "m1", planId: "p1", counterparts: ["m2"], verifiedBy: ["checkin", "checkin"], origin: "engine", publicVenue: true })).toBeDefined();
  });
});
