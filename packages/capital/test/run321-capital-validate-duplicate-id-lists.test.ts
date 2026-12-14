import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("capital-validate-duplicate-id-lists", () => {
  test("capital-validate-duplicate-id-lists", () => {
    expect(validateCapitalEvent({ id: "e1", t: 0, type: "fraud_confirmed", members: ["a", "a"] })).toBeDefined();
    expect(validateCapitalEvent({ id: "e1", t: 0, type: "organized", organizer: "o", planId: "p", publicVenue: true, recurring: false, attendees: ["a", "a"], label: "dinner" })).toBeDefined();
    expect(validateCapitalEvent({ id: "e1", t: 0, type: "fraud_confirmed", members: ["a", "b"] })).toBeUndefined();
  });
});
