import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-public-venue-yes", () => {
  test("cap-validate-public-venue-yes", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "plan_attended", member: "a", planId: "p1", counterparts: ["b"], verifiedBy: ["counterpart"], origin: "engine", publicVenue: "yes" })).toBeUndefined();
  });
});
