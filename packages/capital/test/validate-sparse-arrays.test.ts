import { describe, expect, it } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

// Array.prototype.every skips holes, so a sparse array used to pass the
// id-list and verification-list checks with no entries at all: a
// fraud_confirmed naming nobody (length 2, both holes) validated, as did
// a value_received "with" list and a plan_attended verifiedBy list that
// contain nothing. The ledger then records an event whose participants
// do not exist.
describe("validateCapitalEvent sparse arrays", () => {
  const sparse = () => new Array(2) as string[];

  it("refuses sparse id and verification lists", () => {
    expect(validateCapitalEvent({
      id: "e1", t: 1, type: "fraud_confirmed", members: sparse(),
    })).toBe("members must be a non-empty list of member ids");
    expect(validateCapitalEvent({
      id: "e2", t: 1, type: "value_received", member: "a", with: sparse(),
    })).toBe("with must be member ids");
    expect(validateCapitalEvent({
      id: "e3", t: 1, type: "value_received", member: "a", with: ["b"], confirmedBy: sparse(),
    })).toBe("confirmedBy");
    expect(validateCapitalEvent({
      id: "e4", t: 1, type: "plan_attended", member: "a", planId: "p",
      counterparts: ["b"], verifiedBy: sparse(), origin: "engine", publicVenue: true,
    })).toBe("verifiedBy");
    expect(validateCapitalEvent({
      id: "e5", t: 1, type: "organized", organizer: "a", planId: "p",
      publicVenue: true, recurring: false, attendees: sparse(), label: "x",
    })).toBe("attendees");
    // A hole among real entries is refused too, not silently skipped.
    const holed = ["b", "c"];
    delete holed[0];
    expect(validateCapitalEvent({
      id: "e6", t: 1, type: "fraud_confirmed", members: holed,
    })).toBe("members must be a non-empty list of member ids");
  });

  it("still accepts dense lists", () => {
    expect(validateCapitalEvent({
      id: "e7", t: 1, type: "fraud_confirmed", members: ["a", "b"],
    })).toBeUndefined();
    expect(validateCapitalEvent({
      id: "e8", t: 1, type: "plan_attended", member: "a", planId: "p",
      counterparts: ["b"], verifiedBy: ["checkin"], origin: "engine", publicVenue: true,
    })).toBeUndefined();
    expect(validateCapitalEvent({
      id: "e9", t: 1, type: "value_received", member: "a", with: [],
    })).toBeUndefined();
  });
});
