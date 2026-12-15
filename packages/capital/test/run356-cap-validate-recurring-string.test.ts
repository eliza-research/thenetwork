import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-recurring-string", () => {
  test("cap-validate-recurring-string", () => {
    const ev = { id: "e1", t: 1000, type: "organized", organizer: "a", planId: "p1", publicVenue: true, recurring: "true", attendees: ["b", "c"], label: "dinner" };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.recurring).toBe(true);
  });
});
