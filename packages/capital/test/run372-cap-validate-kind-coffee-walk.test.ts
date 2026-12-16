import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-kind-coffee-walk", () => {
  test("cap-validate-kind-coffee-walk", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "plan_accepted", member: "a", planId: "p1", kind: "coffee", startsAt: 10 })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e2", t: 1, type: "plan_accepted", member: "a", planId: "p2", kind: "walk", startsAt: 10 })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e3", t: 1, type: "plan_accepted", member: "a", planId: "p3", kind: "bogus", startsAt: 10 })).toBeDefined();
  });
});
