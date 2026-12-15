import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-counterpart-verification-empty", () => {
  test("cap-validate-counterpart-verification-empty", () => {
    const base = { id: "e1", t: 1000, type: "plan_attended", member: "a", planId: "p1", counterparts: [], origin: "member", publicVenue: true };
    expect(validateCapitalEvent({ ...base, verifiedBy: ["counterpart"] })).toContain("counterpart");
    expect(validateCapitalEvent({ ...base, verifiedBy: ["checkin"] })).toBeUndefined();
    expect(validateCapitalEvent({ ...base, counterparts: ["b"], verifiedBy: ["counterpart"] })).toBeUndefined();
    expect(validateCapitalEvent({ ...base, counterparts: ["a"], verifiedBy: ["counterpart"] })).toContain("counterpart");
    expect(validateCapitalEvent({ ...base, counterparts: ["a", "b"], verifiedBy: ["counterpart"] })).toBeUndefined();
  });
});
