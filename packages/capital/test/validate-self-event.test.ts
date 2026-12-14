import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("validateCapitalEvent self-referential events", () => {
  test("a member cannot vouch for, help or confirm themself", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "member_joined", member: "m1", age: 30, vouchedBy: "m1" })).toBeDefined();
    expect(validateCapitalEvent({ id: "e2", t: 1, type: "help_given", helper: "m1", recipient: "m1", helpId: "h1" })).toBeDefined();
    expect(validateCapitalEvent({ id: "e3", t: 1, type: "need_answered", member: "m1", needId: "n1", confirmedBy: "m1" })).toBeDefined();
  });
  test("the same events with another member, or staff confirmation, are well formed", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "member_joined", member: "m1", age: 30, vouchedBy: "m2" })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e2", t: 1, type: "help_given", helper: "m1", recipient: "m2", helpId: "h1" })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e3", t: 1, type: "need_answered", member: "m1", needId: "n1", confirmedBy: "staff" })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e4", t: 1, type: "member_joined", member: "m1", age: 30 })).toBeUndefined();
  });
});
