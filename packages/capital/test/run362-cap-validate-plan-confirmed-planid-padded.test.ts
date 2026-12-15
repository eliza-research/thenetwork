import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-plan-confirmed-planid-padded", () => {
  test("cap-validate-plan-confirmed-planid-padded", () => {
    const ev = { id: "e1", t: 1000, type: "plan_confirmed", member: "a", planId: " p1 " };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.planId).toBe("p1");
  });
});
