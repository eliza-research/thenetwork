import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";
describe("capital event field validation", () => {
  test("blank ids, fractional/negative ages and fractional items refuse", () => {
    expect(validateCapitalEvent({ id: " ", t: 0, type: "member_activated", member: "m1" })).toMatch(/id/);
    expect(validateCapitalEvent({ id: "e1", t: 0, type: "member_activated", member: "  " })).toMatch(/member/);
    expect(validateCapitalEvent({ id: "e1", t: 0, type: "age_updated", member: "m1", age: -3 })).toMatch(/age/);
    expect(validateCapitalEvent({ id: "e1", t: 0, type: "age_updated", member: "m1", age: 17.5 })).toMatch(/age/);
    expect(validateCapitalEvent({ id: "e1", t: 0, type: "review_completed", member: "m1", items: 1.5 })).toMatch(/items/);
    expect(validateCapitalEvent({ id: "e1", t: 0, type: "review_completed", member: "m1", items: 3 })).toBeUndefined();
  });
});
