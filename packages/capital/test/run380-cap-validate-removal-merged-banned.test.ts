import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-removal-merged-banned", () => {
  test("cap-validate-removal-merged-banned", () => {
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "member_removed", "member": "a", "reason": "merged"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "member_removed", "member": "a", "reason": "banned"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "member_removed", "member": "a", "reason": "bogus_value"})).toBe("reason");
  });
});
