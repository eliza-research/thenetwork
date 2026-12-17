import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-abuse-theft-vandalism", () => {
  test("cap-validate-abuse-theft-vandalism", () => {
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "abuse_confirmed", "member": "a", "kind": "theft"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "abuse_confirmed", "member": "a", "kind": "vandalism"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "abuse_confirmed", "member": "a", "kind": "bogus_value"})).toBe("kind");
  });
});
