import { describe, expect, it } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";
import { CapitalLedger } from "../src/ledger.ts";
import { MemoryCapitalStore } from "../src/store.ts";

describe("validateCapitalEvent review_completed items", () => {
  const event = (items: unknown) => ({ id: "e1", t: 1, type: "review_completed", member: "m1", items });

  it("accepts a whole item count", () => {
    expect(validateCapitalEvent(event(3))).toBeUndefined();
    expect(validateCapitalEvent(event(0))).toBeUndefined();
  });

  it("refuses a fractional item count instead of crediting part of an item", () => {
    expect(validateCapitalEvent(event(1.5))).toBe("items must be a whole number, 0 or more");
  });

  it("replays a stored legacy fractional count but refuses it as a new write", () => {
    const store = new MemoryCapitalStore();
    store.appendEvent({ type: "member_joined", id: "join", t: 1, member: "m1", age: 30 });
    store.appendEvent({ type: "review_completed", id: "review", t: 2, member: "m1", items: 1.5 });
    const ledger = new CapitalLedger({}, { store });
    expect(ledger.balance("m1")).toBeGreaterThan(0);
    expect(() => ledger.record({ type: "review_completed", id: "review2", t: 3, member: "m1", items: 1.5 })).toThrow("items must be a whole number");
  });
});
