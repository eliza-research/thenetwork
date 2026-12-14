import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("capital-validate-organizer-in-attendees", () => {
  test("capital-validate-organizer-in-attendees", () => {
    const ev = { id: "e1", t: 1, type: "organized", organizer: "a", planId: "p1", publicVenue: true, recurring: false, attendees: ["a", "b"], label: "Dinner" }; expect(validateCapitalEvent(ev as never)).toContain("organizer");
    const ev2 = { id: "e1", t: 1, type: "organized", organizer: "a", planId: "p1", publicVenue: true, recurring: false, attendees: ["b", "c"], label: "Dinner" }; expect(validateCapitalEvent(ev2 as never)).toBeUndefined();
  });
});
