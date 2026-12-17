import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-origin-website-newsletter", () => {
  test("cap-validate-origin-website-newsletter", () => {
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_attended", "member": "a", "planId": "p1", "counterparts": ["b"], "verifiedBy": ["checkin"], "publicVenue": true, "origin": "website"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_attended", "member": "a", "planId": "p1", "counterparts": ["b"], "verifiedBy": ["checkin"], "publicVenue": true, "origin": "newsletter"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_attended", "member": "a", "planId": "p1", "counterparts": ["b"], "verifiedBy": ["checkin"], "publicVenue": true, "origin": "bogus_value"})).toBe("origin");
  });
});
