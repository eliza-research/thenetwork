import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-abuse-impersonation-grooming", () => {
  test("cap-validate-abuse-impersonation-grooming", () => {
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "abuse_confirmed", "member": "a", "kind": "impersonation"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "abuse_confirmed", "member": "a", "kind": "grooming"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "abuse_confirmed", "member": "a", "kind": "bogus_value"})).toBe("kind");
  });
});
