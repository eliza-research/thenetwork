import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-state-traveling-sick", () => {
  test("cap-validate-state-traveling-sick", () => {
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "state_changed", "member": "a", "state": "traveling"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "state_changed", "member": "a", "state": "sick"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "state_changed", "member": "a", "state": "bogus_value"})).toBe("state");
  });
});
