import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-kind-brunch-picnic", () => {
  test("cap-validate-kind-brunch-picnic", () => {
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_accepted", "member": "a", "planId": "p1", "startsAt": 2, "kind": "brunch"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_accepted", "member": "a", "planId": "p1", "startsAt": 2, "kind": "picnic"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_accepted", "member": "a", "planId": "p1", "startsAt": 2, "kind": "bogus_value"})).toBe("kind");
  });
});
