import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-kind-class-workshop", () => {
  test("cap-validate-kind-class-workshop", () => {
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_accepted", "member": "a", "planId": "p1", "startsAt": 2, "kind": "class"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_accepted", "member": "a", "planId": "p1", "startsAt": 2, "kind": "workshop"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_accepted", "member": "a", "planId": "p1", "startsAt": 2, "kind": "bogus_value"})).toBe("kind");
  });
});
