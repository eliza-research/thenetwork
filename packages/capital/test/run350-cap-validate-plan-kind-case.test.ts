import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-plan-kind-case", () => {
  test("cap-validate-plan-kind-case", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1000, type: "plan_accepted", member: "a", planId: "p1", kind: "Intro", startsAt: 2000 })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e2", t: 1000, type: "plan_accepted", member: "a", planId: "p1", kind: "intro", startsAt: 2000 })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e3", t: 1000, type: "plan_accepted", member: "a", planId: "p1", kind: "party", startsAt: 2000 })).toBe("kind");
  });
});
