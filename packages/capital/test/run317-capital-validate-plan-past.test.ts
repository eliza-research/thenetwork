import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("capital-validate-plan-past", () => {
  test("capital-validate-plan-past", () => {
    expect(validateCapitalEvent({ id: "e1", t: 2000, type: "plan_accepted", member: "m1", planId: "p1", kind: "plan", startsAt: 1000 })).toBeDefined();
  });
});
