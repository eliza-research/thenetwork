import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-checkin-hyphen", () => {
  test("cap-validate-checkin-hyphen", () => {
    const ev = { id: "e1", t: 1000, type: "plan_attended", member: "a", planId: "p1", counterparts: ["b"], verifiedBy: ["check-in"], origin: "member", publicVenue: true };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.verifiedBy).toEqual(["checkin"]);
    expect(validateCapitalEvent({ id: "e2", t: 1000, type: "plan_attended", member: "a", planId: "p1", counterparts: ["b"], verifiedBy: ["guess"], origin: "member", publicVenue: true })).toBeDefined();
    const broad = { id: "e3", t: 1000, type: "plan_attended", member: "a", planId: "p1", counterparts: ["b"], verifiedBy: ["check--in"], origin: "member", publicVenue: true };
    expect(validateCapitalEvent(broad)).toContain("verifiedBy");
    expect(broad.verifiedBy).toEqual(["check--in"]);
    const partial = { id: "e4", t: 1000, type: "plan_attended", member: "a", planId: "p1", counterparts: ["b"], verifiedBy: ["check-in", "guess"], origin: "member", publicVenue: true };
    expect(validateCapitalEvent(partial)).toContain("verifiedBy");
    expect(partial.verifiedBy).toEqual(["check-in", "guess"]);
  });
});
