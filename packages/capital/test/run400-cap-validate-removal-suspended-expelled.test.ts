import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";
import { CapitalLedger } from "../src/ledger.ts";

describe("cap-validate-removal-suspended-expelled", () => {
  test("cap-validate-removal-suspended-expelled", () => {
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "member_removed", "member": "a", "reason": "suspended"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "member_removed", "member": "a", "reason": "expelled"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "member_removed", "member": "a", "reason": "bogus_value"})).toBe("reason");
    const attendedAfter = (reason: string) => {
      const ledger = new CapitalLedger();
      ledger.record({ id: "j1", t: 1, type: "member_joined", member: "a", age: 30 } as never);
      ledger.record({ id: "j2", t: 2, type: "member_joined", member: "b", age: 30 } as never);
      ledger.record({ id: "p1", t: 3, type: "plan_accepted", member: "a", planId: "plan1", kind: "plan", startsAt: 100 } as never);
      ledger.record({ id: "r1", t: 4, type: "member_removed", member: "a", reason } as never);
      return ledger.record({ id: "at1", t: 5, type: "plan_attended", member: "a", planId: "plan1", counterparts: ["b"], verifiedBy: ["counterpart"], origin: "member", publicVenue: true } as never);
    };
    expect(attendedAfter("suspended").length).toBeGreaterThan(0);
    expect(attendedAfter("expelled")).toEqual([]);
  });
});
