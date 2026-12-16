import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-abuse-stalking-extortion", () => {
  test("cap-validate-abuse-stalking-extortion", () => {
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "abuse_confirmed", "member": "a", "kind": "stalking"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "abuse_confirmed", "member": "a", "kind": "extortion"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "abuse_confirmed", "member": "a", "kind": "bogus_value"})).toBe("kind");
  });
});
