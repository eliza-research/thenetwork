import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-recurring-yes", () => {
  test("cap-validate-recurring-yes", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "organized", organizer: "a", planId: "p1", publicVenue: true, recurring: "yes", attendees: ["b"], label: "dinner" })).toBeUndefined();
  });
});
