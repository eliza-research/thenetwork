import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-state-sleeping-exercising", () => {
  test("cap-validate-state-sleeping-exercising", () => {
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "state_changed", "member": "a", "state": "sleeping"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "state_changed", "member": "a", "state": "exercising"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "state_changed", "member": "a", "state": "bogus_value"})).toBe("state");
  });
});
