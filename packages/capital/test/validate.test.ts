import { describe, expect, it } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("validateCapitalEvent review_completed items", () => {
  const event = (items: unknown) => ({ id: "e1", t: 1, type: "review_completed", member: "m1", items });

  it("accepts a whole item count", () => {
    expect(validateCapitalEvent(event(3))).toBeUndefined();
    expect(validateCapitalEvent(event(0))).toBeUndefined();
  });

  it("refuses a fractional item count instead of crediting part of an item", () => {
    expect(validateCapitalEvent(event(1.5))).toBe("items must be a whole number, 0 or more");
  });
});
