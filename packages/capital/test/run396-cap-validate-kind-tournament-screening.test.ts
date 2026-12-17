import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";
import { CapitalLedger } from "../src/ledger.ts";

describe("cap-validate-kind-tournament-screening", () => {
  test("cap-validate-kind-tournament-screening", () => {
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_accepted", "member": "a", "planId": "p1", "startsAt": 2, "kind": "tournament"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_accepted", "member": "a", "planId": "p1", "startsAt": 2, "kind": "screening"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_accepted", "member": "a", "planId": "p1", "startsAt": 2, "kind": "bogus_value"})).toBe("kind");
    expect(CapitalLedger.replay([{ id: "e2", t: 1, type: "plan_accepted", member: "a", planId: "p1", startsAt: 2, kind: "tournament" }]).all()).toEqual([]);
    expect(CapitalLedger.replay([{ id: "e3", t: 1, type: "plan_accepted", member: "a", planId: "p2", startsAt: 2, kind: "screening" }]).balance("a")).toBe(0);
  });
});
