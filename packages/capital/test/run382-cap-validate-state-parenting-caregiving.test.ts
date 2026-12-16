import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-state-parenting-caregiving", () => {
  test("cap-validate-state-parenting-caregiving", () => {
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "state_changed", "member": "a", "state": "parenting"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "state_changed", "member": "a", "state": "caregiving"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "state_changed", "member": "a", "state": "bogus_value"})).toBe("state");
  });
});
