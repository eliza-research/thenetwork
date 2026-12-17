import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-verification-voiceprint-retina", () => {
  test("cap-validate-verification-voiceprint-retina", () => {
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_attended", "member": "a", "planId": "p1", "counterparts": ["b"], "origin": "member", "publicVenue": true, "verifiedBy": ["voiceprint"]})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_attended", "member": "a", "planId": "p1", "counterparts": ["b"], "origin": "member", "publicVenue": true, "verifiedBy": ["retina"]})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_attended", "member": "a", "planId": "p1", "counterparts": ["b"], "origin": "member", "publicVenue": true, "verifiedBy": ["bogus_value"]})).toBe("verifiedBy");
  });
});
