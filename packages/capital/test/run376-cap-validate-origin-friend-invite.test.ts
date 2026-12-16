import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-origin-friend-invite", () => {
  test("cap-validate-origin-friend-invite", () => {
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_attended", "member": "a", "planId": "p1", "counterparts": ["b"], "verifiedBy": ["checkin"], "publicVenue": true, "origin": "friend"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_attended", "member": "a", "planId": "p1", "counterparts": ["b"], "verifiedBy": ["checkin"], "publicVenue": true, "origin": "invite"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_attended", "member": "a", "planId": "p1", "counterparts": ["b"], "verifiedBy": ["checkin"], "publicVenue": true, "origin": "bogus_value"})).toBe("origin");
  });
});
