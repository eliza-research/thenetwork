import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("capital-validate-attendance-verification-empty", () => {
  test("capital-validate-attendance-verification-empty", () => {
    const base = { id: "e1", t: 0, type: "plan_attended", member: "a", planId: "p", counterparts: ["b"], origin: "member", publicVenue: true };
    expect(validateCapitalEvent({ ...base, verifiedBy: [] })).toBeDefined();
    expect(validateCapitalEvent({ ...base, verifiedBy: ["counterpart"] })).toBeUndefined();
  });
});
