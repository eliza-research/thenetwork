import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-confirmers-single", () => {
  test("cap-validate-confirmers-single", () => {
    const ev = { id: "e1", t: 1000, type: "plan_attended", member: "a", planId: "p1", counterparts: ["b"], verifiedBy: ["counterpart"], origin: "member", publicVenue: true, confirmers: "b" };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.confirmers).toEqual(["b"]);
  });
});
