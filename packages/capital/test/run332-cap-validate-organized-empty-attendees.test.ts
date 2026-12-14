import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-organized-empty-attendees", () => {
  test("cap-validate-organized-empty-attendees", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "organized", organizer: "m", planId: "p", publicVenue: true, recurring: false, attendees: [], label: "dinner" })).toMatch(/attendees/);
    expect(validateCapitalEvent({ id: "e2", t: 1, type: "organized", organizer: "m", planId: "p", publicVenue: true, recurring: false, attendees: ["a", "b"], label: "dinner" })).toBeUndefined();
  });
});
