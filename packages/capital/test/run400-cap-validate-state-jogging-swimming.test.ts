import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-state-jogging-swimming", () => {
  test("cap-validate-state-jogging-swimming", () => {
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "state_changed", "member": "a", "state": "jogging"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "state_changed", "member": "a", "state": "swimming"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "state_changed", "member": "a", "state": "bogus_value"})).toBe("state");
  });
});
