import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-plan-kind-meetup", () => {
  test("cap-validate-plan-kind-meetup", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "plan_accepted", member: "a", planId: "p1", kind: "meetup", startsAt: 10 })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e2", t: 1, type: "plan_accepted", member: "a", planId: "p2", kind: "gathering", startsAt: 10 })).toBeUndefined();
  });
});
