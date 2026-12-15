import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-startsat-fractional", () => {
  test("cap-validate-startsat-fractional", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "plan_accepted", member: "a", planId: "p1", kind: "plan", startsAt: 1000.5 })).toBeDefined();
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "plan_accepted", member: "a", planId: "p1", kind: "plan", startsAt: -5 })).toBeDefined();
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "plan_accepted", member: "a", planId: "p1", kind: "plan", startsAt: 2000 })).toBeUndefined();
  });
});
