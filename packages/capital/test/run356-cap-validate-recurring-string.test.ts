import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-recurring-string", () => {
  test("cap-validate-recurring-string", () => {
    const ev = { id: "e1", t: 1000, type: "organized", organizer: "a", planId: "p1", publicVenue: true, recurring: "true", attendees: ["b", "c"], label: "dinner" };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.recurring).toBe(true);
    const off = { id: "e2", t: 1000, type: "organized", organizer: "a", planId: "p1", publicVenue: true, recurring: "false", attendees: ["b"], label: "dinner" };
    expect(validateCapitalEvent(off)).toBeUndefined();
    expect(off.recurring).toBe(false);
    const yes = { id: "e3", t: 1000, type: "organized", organizer: "a", planId: "p1", publicVenue: true, recurring: "yes", attendees: ["b"], label: "dinner" };
    expect(validateCapitalEvent(yes)).toContain("recurring");
    expect(yes.recurring).toBe("yes");
    const failing = { id: "e4", t: 1000, type: "organized", organizer: "a", planId: "p1", publicVenue: true, recurring: "true", attendees: "b", label: "dinner" };
    expect(validateCapitalEvent(failing)).toContain("attendees");
    expect(failing.recurring).toBe("true");
  });
});
