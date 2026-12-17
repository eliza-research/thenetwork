import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";
import { pairChosen } from "../src/ledger.ts";

describe("cap-validate-verification-stamp-code", () => {
  test("cap-validate-verification-stamp-code", () => {
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_attended", "member": "a", "planId": "p1", "counterparts": ["b"], "origin": "member", "publicVenue": true, "verifiedBy": ["stamp"]})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_attended", "member": "a", "planId": "p1", "counterparts": ["b"], "origin": "member", "publicVenue": true, "verifiedBy": ["code"]})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_attended", "member": "a", "planId": "p1", "counterparts": ["b"], "origin": "member", "publicVenue": true, "verifiedBy": ["bogus_value"]})).toBe("verifiedBy");
    expect(pairChosen("organizer", ["stamp"])).toBe(false);
    expect(pairChosen("organizer", ["code"])).toBe(false);
    expect(pairChosen("organizer", ["counterpart"])).toBe(true);
    expect(pairChosen("engine", ["stamp"])).toBe(false);
  });
});
