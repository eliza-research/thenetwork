import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-public-venue-string", () => {
  test("cap-validate-public-venue-string", () => {
    const ev = { id: "e1", t: 1000, type: "plan_attended", member: "a", planId: "p1", counterparts: ["b"], verifiedBy: ["counterpart"], origin: "member", publicVenue: "true" };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.publicVenue).toBe(true);
    const priv = { id: "e2", t: 1000, type: "plan_attended", member: "a", planId: "p1", counterparts: ["b"], verifiedBy: ["counterpart"], origin: "member", publicVenue: "false" };
    expect(validateCapitalEvent(priv)).toBeUndefined();
    expect(priv.publicVenue).toBe(false);
    const failing = { id: "e3", t: 1000, type: "plan_attended", member: "a", planId: "p1", counterparts: ["b"], verifiedBy: ["counterpart"], origin: "member", publicVenue: "true", confirmers: [""] };
    expect(validateCapitalEvent(failing)).toContain("confirmers");
    expect(failing.publicVenue).toBe("true");
  });
});
