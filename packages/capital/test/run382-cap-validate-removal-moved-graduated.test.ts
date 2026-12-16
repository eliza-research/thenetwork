import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-removal-moved-graduated", () => {
  test("cap-validate-removal-moved-graduated", () => {
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "member_removed", "member": "a", "reason": "moved"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "member_removed", "member": "a", "reason": "graduated"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "member_removed", "member": "a", "reason": "bogus_value"})).toBe("reason");
  });
});
