import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-attendees-single", () => {
  test("cap-validate-attendees-single", () => {
    const ev = { id: "e1", t: 1000, type: "organized", organizer: "a", planId: "p1", publicVenue: true, recurring: false, attendees: "b", label: "climbing night" };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.attendees).toEqual(["b"]);
  });
});
