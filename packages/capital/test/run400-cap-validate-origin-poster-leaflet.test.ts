import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-origin-poster-leaflet", () => {
  test("cap-validate-origin-poster-leaflet", () => {
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_attended", "member": "a", "planId": "p1", "counterparts": ["b"], "verifiedBy": ["checkin"], "publicVenue": true, "origin": "poster"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_attended", "member": "a", "planId": "p1", "counterparts": ["b"], "verifiedBy": ["checkin"], "publicVenue": true, "origin": "leaflet"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_attended", "member": "a", "planId": "p1", "counterparts": ["b"], "verifiedBy": ["checkin"], "publicVenue": true, "origin": "bogus_value"})).toBe("origin");
  });
});
