import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-plan-confirmed-planid-padded", () => {
  test("cap-validate-plan-confirmed-planid-padded", () => {
    const ev = { id: "e1", t: 1000, type: "plan_confirmed", member: "a", planId: " p1 " };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.planId).toBe("p1");
    const attended = { id: "e2", t: 1000, type: "plan_attended", member: " a ", planId: " p1 ", counterparts: ["b"], verifiedBy: ["counterpart"], origin: "member", publicVenue: true };
    expect(validateCapitalEvent(attended)).toBeUndefined();
    expect(attended.member).toBe("a");
    expect(attended.planId).toBe("p1");
    const accepted = { id: "e3", t: 1000, type: "plan_accepted", member: "a", planId: " p1 ", kind: "plan", startsAt: 2000 };
    expect(validateCapitalEvent(accepted)).toBeUndefined();
    expect(accepted.planId).toBe("p1");
    const blank = { id: "e4", t: 1000, type: "plan_confirmed", member: "a", planId: "   " };
    expect(validateCapitalEvent(blank)).toContain("planId");
    expect(blank.planId).toBe("   ");
    const failing = { id: "e5", t: 1000, type: "plan_attended", member: " a ", planId: " p1 ", counterparts: ["b"], verifiedBy: ["counterpart"], origin: "nowhere", publicVenue: true };
    expect(validateCapitalEvent(failing)).toContain("origin");
    expect(failing.member).toBe(" a ");
    expect(failing.planId).toBe(" p1 ");
    const frozen = Object.freeze({ id: "e6", t: 1000, type: "plan_confirmed", member: "a", planId: " p1 " });
    expect(validateCapitalEvent(frozen)).toBeUndefined();
    expect(frozen.planId).toBe(" p1 ");
    const frozenAttended = Object.freeze({ id: "e7", t: 1000, type: "plan_attended", member: " a ", planId: " p1 ", counterparts: ["b"], verifiedBy: ["counterpart"], origin: "member", publicVenue: true });
    expect(validateCapitalEvent(frozenAttended)).toBeUndefined();
  });
});
