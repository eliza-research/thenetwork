import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("capital-validate-id-control-chars", () => {
  test("capital-validate-id-control-chars", () => {
    expect(validateCapitalEvent({ id: "e1", t: 0, type: "member_activated", member: "a\nb" })).toBeDefined();
    expect(validateCapitalEvent({ id: "e1", t: 0, type: "plan_confirmed", member: "a", planId: "p\u0000x" })).toBeDefined();
    expect(validateCapitalEvent({ id: "e1", t: 0, type: "member_activated", member: "a" })).toBeUndefined();
  });
});
