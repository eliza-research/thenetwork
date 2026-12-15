import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-startsat-string", () => {
  test("cap-validate-startsat-string", () => {
    const ev = { id: "e1", t: 1000, type: "plan_accepted", member: "a", planId: "p1", kind: "plan", startsAt: "2000" };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.startsAt).toBe(2000);
  });
});
