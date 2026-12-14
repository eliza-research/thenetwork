import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("capital-verifiedby-duplicate-entries", () => {
  test("capital-verifiedby-duplicate-entries", () => {
    const ev = { id: "e1", t: 1, type: "plan_attended", member: "a", planId: "p1", counterparts: ["b"], verifiedBy: ["checkin", "checkin"], origin: "member", publicVenue: true }; expect(validateCapitalEvent(ev)).toContain("verifiedBy");
    expect(validateCapitalEvent({ ...ev, verifiedBy: ["checkin", "counterpart"] })).toBeUndefined();
  });
});
