import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-attended-self-counterpart", () => {
  test("cap-validate-attended-self-counterpart", () => {
    const base = { id: "e1", t: 1, type: "plan_attended", member: "m1", planId: "p1", verifiedBy: ["counterpart"], origin: "member", publicVenue: true }; expect(validateCapitalEvent({ ...base, counterparts: ["m1", "m2"] })).toContain("counterparts");
    expect(validateCapitalEvent({ ...base, counterparts: ["m2"] })).toBeUndefined();
  });
});
