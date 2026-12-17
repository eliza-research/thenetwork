import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-removal-unreachable-unresponsive", () => {
  test("cap-validate-removal-unreachable-unresponsive", () => {
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "member_removed", "member": "a", "reason": "unreachable"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "member_removed", "member": "a", "reason": "unresponsive"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "member_removed", "member": "a", "reason": "bogus_value"})).toBe("reason");
  });
});
