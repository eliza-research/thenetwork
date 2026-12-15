import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-organized-duplicate-attendees", () => {
  test("cap-validate-organized-duplicate-attendees", () => {
    const ev = { id: "e1", t: 1000, type: "organized", organizer: "a", planId: "p1", publicVenue: true, recurring: false, attendees: ["b", "b", "c"], label: "dinner" };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.attendees).toEqual(["b", "c"]);
  });
});
