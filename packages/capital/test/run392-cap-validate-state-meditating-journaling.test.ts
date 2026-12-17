import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-state-meditating-journaling", () => {
  test("cap-validate-state-meditating-journaling", () => {
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "state_changed", "member": "a", "state": "meditating"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "state_changed", "member": "a", "state": "journaling"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "state_changed", "member": "a", "state": "bogus_value"})).toBe("state");
  });
});
