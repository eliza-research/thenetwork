import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-verification-ticket-wristband", () => {
  test("cap-validate-verification-ticket-wristband", () => {
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_attended", "member": "a", "planId": "p1", "counterparts": ["b"], "origin": "member", "publicVenue": true, "verifiedBy": ["ticket"]})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_attended", "member": "a", "planId": "p1", "counterparts": ["b"], "origin": "member", "publicVenue": true, "verifiedBy": ["wristband"]})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_attended", "member": "a", "planId": "p1", "counterparts": ["b"], "origin": "member", "publicVenue": true, "verifiedBy": ["bogus_value"]})).toBe("verifiedBy");
  });
});
