import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-fractional-event-time", () => {
  test("cap-validate-fractional-event-time", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1000.5, type: "member_activated", member: "m" })).toMatch(/integer/); expect(validateCapitalEvent({ id: "e2", t: 1000, type: "plan_accepted", member: "m", planId: "p", kind: "plan", startsAt: 2000.5 })).toMatch(/startsAt/);
    expect(validateCapitalEvent({ id: "e3", t: 1000, type: "member_activated", member: "m" })).toBeUndefined();
  });
});
