import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-plan-kind-padded", () => {
  test("cap-validate-plan-kind-padded", () => {
    const ev = { id: "e1", t: 1000, type: "plan_accepted", member: "a", planId: "p1", kind: " plan ", startsAt: 2000 };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.kind).toBe("plan");
  });
});
