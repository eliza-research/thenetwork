import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-attendees-padded", () => {
  test("cap-validate-attendees-padded", () => {
    const ev = { id: "e1", t: 1000, type: "organized", organizer: "a", planId: "p1", publicVenue: true, recurring: false, attendees: [" b ", "c"], label: "dinner" };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.attendees).toEqual(["b", "c"]);
  });
});
