import { describe, expect, it } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("validateCapitalEvent blank strings", () => {
  it("rejects whitespace-only ids and member ids", () => {
    expect(validateCapitalEvent({ id: " ", t: 1, type: "member_activated", member: "m1" })).toBeDefined();
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "member_activated", member: "  " })).toBeDefined();
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "fraud_confirmed", members: [" "] })).toBeDefined();
  });
  it("still accepts ordinary events", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "member_activated", member: "m1" })).toBeUndefined();
  });
});
