import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-abuse-defamation-sabotage", () => {
  test("cap-validate-abuse-defamation-sabotage", () => {
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "abuse_confirmed", "member": "a", "kind": "defamation"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "abuse_confirmed", "member": "a", "kind": "sabotage"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "abuse_confirmed", "member": "a", "kind": "bogus_value"})).toBe("kind");
  });
});
