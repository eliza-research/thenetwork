import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-plan-startsat-invalid", () => {
  test("cap-plan-startsat-invalid", () => {
    const ev = (startsAt: number) => ({ id: "e1", t: 1000, type: "plan_accepted", member: "a", planId: "p1", kind: "plan", startsAt });
    expect(validateCapitalEvent(ev(999))).toBeDefined(); expect(validateCapitalEvent(ev(1000.5))).toBeDefined(); expect(validateCapitalEvent(ev(-5))).toBeDefined();
    expect(validateCapitalEvent(ev(2000))).toBeUndefined();
  });
});
