import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-kind-hike-trip", () => {
  test("cap-validate-kind-hike-trip", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "plan_accepted", member: "a", planId: "p1", kind: "hike", startsAt: 10 })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e2", t: 1, type: "plan_accepted", member: "a", planId: "p2", kind: "trip", startsAt: 10 })).toBeUndefined();
  });
});
