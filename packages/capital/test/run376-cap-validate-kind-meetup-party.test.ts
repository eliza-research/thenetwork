import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-kind-meetup-party", () => {
  test("cap-validate-kind-meetup-party", () => {
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_accepted", "member": "a", "planId": "p1", "startsAt": 2, "kind": "meetup"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_accepted", "member": "a", "planId": "p1", "startsAt": 2, "kind": "party"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_accepted", "member": "a", "planId": "p1", "startsAt": 2, "kind": "bogus_value"})).toBe("kind");
  });
});
