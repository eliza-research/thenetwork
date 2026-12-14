import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("capital-validate-blank-label", () => {
  test("capital-validate-blank-label", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "organized", organizer: "m1", planId: "p1", publicVenue: true, recurring: false, attendees: [], label: "  " })).toBeDefined();
  });
});
