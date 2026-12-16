import { describe, expect, test } from "vitest";
import { pairChosen } from "../src/ledger.ts";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-verification-ticket-wristband", () => {
  test("cap-validate-verification-ticket-wristband", () => {
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_attended", "member": "a", "planId": "p1", "counterparts": ["b"], "origin": "member", "publicVenue": true, "verifiedBy": ["ticket"]})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_attended", "member": "a", "planId": "p1", "counterparts": ["b"], "origin": "member", "publicVenue": true, "verifiedBy": ["wristband"]})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_attended", "member": "a", "planId": "p1", "counterparts": ["b"], "origin": "member", "publicVenue": true, "verifiedBy": ["bogus_value"]})).toBe("verifiedBy");
    expect(pairChosen("organizer", ["ticket"])).toBe(false);
    expect(pairChosen("organizer", ["wristband"])).toBe(false);
    expect(pairChosen("organizer", ["counterpart"])).toBe(true);
    expect(pairChosen("member", ["ticket"])).toBe(true);
  });
});
