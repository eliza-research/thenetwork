import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";
import { CapitalLedger } from "../src/ledger.ts";

describe("cap-validate-state-fishing-camping", () => {
  test("cap-validate-state-fishing-camping", () => {
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "state_changed", "member": "a", "state": "fishing"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "state_changed", "member": "a", "state": "camping"})).toBeUndefined();
    expect(validateCapitalEvent({"id": "e1", "t": 1, "type": "state_changed", "member": "a", "state": "bogus_value"})).toBe("state");
    expect(CapitalLedger.replay([{ id: "e2", t: 2, type: "state_changed", member: "a", state: "fishing" } as never]).all()).toEqual([]);
    expect(CapitalLedger.replay([{ id: "e3", t: 2, type: "state_changed", member: "a", state: "camping" } as never]).all()).toEqual([]);
  });
});
