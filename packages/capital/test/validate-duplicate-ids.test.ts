import { describe, expect, it } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";
describe("capital event duplicate ids", () => {
  it("refuses repeated counterparts and members", () => {
    expect(validateCapitalEvent({ id: "e1", t: 0, type: "value_received", member: "m1", with: ["m2", "m2"] })).toMatch(/with/);
    expect(validateCapitalEvent({ id: "e1", t: 0, type: "fraud_confirmed", members: ["m1", "m1"] })).toMatch(/members/);
    expect(validateCapitalEvent({ id: "e1", t: 0, type: "value_received", member: "m1", with: ["m2", "m3"] })).toBeUndefined();
  });
});
