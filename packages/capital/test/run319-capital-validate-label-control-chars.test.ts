import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("capital-validate-label-control-chars", () => {
  test("capital-validate-label-control-chars", () => {
    const base = { id: "e1", t: 1, type: "organized", organizer: "o", planId: "p", publicVenue: true, recurring: false, attendees: ["a", "b"] };
    expect(validateCapitalEvent({ ...base, label: "climb\u0007night" })).toBe("label");
    expect(validateCapitalEvent({ ...base, label: "climbing night" })).toBeUndefined();
  });
});
