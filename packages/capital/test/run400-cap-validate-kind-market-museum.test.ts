import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-kind-market-museum", () => {
  test("cap-validate-kind-market-museum", () => {
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_accepted", "member": "a", "planId": "p1", "startsAt": 2, "kind": "market"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_accepted", "member": "a", "planId": "p1", "startsAt": 2, "kind": "museum"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "plan_accepted", "member": "a", "planId": "p1", "startsAt": 2, "kind": "bogus_value"})).toBe("kind");
  });
});
