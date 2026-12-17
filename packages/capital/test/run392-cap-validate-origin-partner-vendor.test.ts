import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-origin-partner-vendor", () => {
  test("cap-validate-origin-partner-vendor", () => {
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_attended", "member": "a", "planId": "p1", "counterparts": ["b"], "verifiedBy": ["checkin"], "publicVenue": true, "origin": "partner"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_attended", "member": "a", "planId": "p1", "counterparts": ["b"], "verifiedBy": ["checkin"], "publicVenue": true, "origin": "vendor"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_attended", "member": "a", "planId": "p1", "counterparts": ["b"], "verifiedBy": ["checkin"], "publicVenue": true, "origin": "bogus_value"})).toBe("origin");
  });
});
