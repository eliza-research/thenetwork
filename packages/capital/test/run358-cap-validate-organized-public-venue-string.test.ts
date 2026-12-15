import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-organized-public-venue-string", () => {
  test("cap-validate-organized-public-venue-string", () => {
    const ev = { id: "e1", t: 1000, type: "organized", organizer: "a", planId: "p1", publicVenue: "true", recurring: false, attendees: ["b", "c"], label: "dinner" };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.publicVenue).toBe(true);
  });
});
