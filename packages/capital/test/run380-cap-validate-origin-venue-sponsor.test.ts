import { describe, expect, test } from "vitest";
import { pairChosen } from "../src/ledger.ts";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-origin-venue-sponsor", () => {
  test("cap-validate-origin-venue-sponsor", () => {
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_attended", "member": "a", "planId": "p1", "counterparts": ["b"], "verifiedBy": ["checkin"], "publicVenue": true, "origin": "venue"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_attended", "member": "a", "planId": "p1", "counterparts": ["b"], "verifiedBy": ["checkin"], "publicVenue": true, "origin": "sponsor"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_attended", "member": "a", "planId": "p1", "counterparts": ["b"], "verifiedBy": ["checkin"], "publicVenue": true, "origin": "bogus_value"})).toBe("origin");
    expect(pairChosen("venue", ["counterpart"])).toBe(false);
    expect(pairChosen("sponsor", ["counterpart"])).toBe(false);
    expect(pairChosen("member", ["counterpart"])).toBe(true);
    expect(pairChosen("organizer", ["counterpart"])).toBe(true);
  });
});
