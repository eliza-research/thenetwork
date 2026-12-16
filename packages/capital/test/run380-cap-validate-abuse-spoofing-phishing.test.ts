import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-abuse-spoofing-phishing", () => {
  test("cap-validate-abuse-spoofing-phishing", () => {
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "abuse_confirmed", "member": "a", "kind": "spoofing"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "abuse_confirmed", "member": "a", "kind": "phishing"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "abuse_confirmed", "member": "a", "kind": "bogus_value"})).toBe("kind");
  });
});
