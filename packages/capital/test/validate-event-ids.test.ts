import { describe, expect, it } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("validateCapitalEvent id and count hygiene", () => {
  it("refuses whitespace-padded or blank ids and members", () => {
    for (const id of [" ", " e1", "e1 "]) {
      expect(validateCapitalEvent({ id, t: 1, type: "member_activated", member: "m1" })).toBeDefined();
    }
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "member_activated", member: " m1" })).toBeDefined();
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "member_activated", member: "m1" })).toBeUndefined();
  });
  it("refuses fractional, negative or implausible ages", () => {
    for (const age of [-5, 17.5, 9999]) {
      expect(validateCapitalEvent({ id: "e1", t: 1, type: "member_joined", member: "m1", age })).toBeDefined();
    }
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "member_joined", member: "m1", age: 30 })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "member_joined", member: "m1", age: null })).toBeUndefined();
  });
  it("refuses fractional review item counts", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "review_completed", member: "m1", items: 2.5 })).toBeDefined();
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "review_completed", member: "m1", items: 3 })).toBeUndefined();
  });
}
  it("reports an unknown BigInt or Symbol type instead of throwing", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: 10n })).toContain("unknown type");
    expect(validateCapitalEvent({ id: "e1", t: 1, type: Symbol("x") })).toContain("unknown type");
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "nope" })).toContain("unknown type");
  });
});
