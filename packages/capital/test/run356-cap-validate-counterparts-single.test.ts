import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-counterparts-single", () => {
  test("cap-validate-counterparts-single", () => {
    const ev = { id: "e1", t: 1000, type: "plan_attended", member: "a", planId: "p1", counterparts: "b", verifiedBy: ["counterpart"], origin: "member", publicVenue: true };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.counterparts).toEqual(["b"]);
    const empty = { id: "e2", t: 1000, type: "plan_attended", member: "a", planId: "p1", counterparts: "", verifiedBy: ["counterpart"], origin: "member", publicVenue: true };
    expect(validateCapitalEvent(empty)).toContain("counterparts");
    expect(empty.counterparts).toBe("");
    const failing = { id: "e3", t: 1000, type: "plan_attended", member: "a", planId: "p1", counterparts: "b", verifiedBy: ["counterpart"], origin: "nowhere", publicVenue: true };
    expect(validateCapitalEvent(failing)).toContain("origin");
    expect(failing.counterparts).toBe("b");
  });
});
