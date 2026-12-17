import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";
import { CapitalLedger } from "../src/ledger.ts";

describe("cap-validate-state-stretching-sketching", () => {
  test("cap-validate-state-stretching-sketching", () => {
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "state_changed", "member": "a", "state": "stretching"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "state_changed", "member": "a", "state": "sketching"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "state_changed", "member": "a", "state": "bogus_value"})).toBe("state");
    expect(CapitalLedger.replay([{ id: "e2", t: 1, type: "state_changed", member: "a", state: "stretching" }]).all()).toEqual([]);
    expect(CapitalLedger.replay([{ id: "e3", t: 1, type: "state_changed", member: "a", state: "sketching" }]).balance("a")).toBe(0);
  });
});
