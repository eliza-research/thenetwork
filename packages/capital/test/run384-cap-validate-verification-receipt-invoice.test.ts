import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";
import { pairChosen } from "../src/ledger.ts";

describe("cap-validate-verification-receipt-invoice", () => {
  test("cap-validate-verification-receipt-invoice", () => {
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_attended", "member": "a", "planId": "p1", "counterparts": ["b"], "origin": "member", "publicVenue": true, "verifiedBy": ["receipt"]})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_attended", "member": "a", "planId": "p1", "counterparts": ["b"], "origin": "member", "publicVenue": true, "verifiedBy": ["invoice"]})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_attended", "member": "a", "planId": "p1", "counterparts": ["b"], "origin": "member", "publicVenue": true, "verifiedBy": ["bogus_value"]})).toBe("verifiedBy");
    expect(pairChosen("organizer", ["receipt"])).toBe(false); expect(pairChosen("organizer", ["invoice"])).toBe(false); expect(pairChosen("organizer", ["checkin"])).toBe(false); expect(pairChosen("organizer", ["counterpart"])).toBe(true);
  });
});
