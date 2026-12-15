import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-verification-case", () => {
  test("cap-validate-verification-case", () => {
    const ev = { id: "e1", t: 1000, type: "plan_attended", member: "a", planId: "p1", counterparts: ["b"], verifiedBy: ["Counterpart"], origin: "member", publicVenue: true };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.verifiedBy).toEqual(["counterpart"]);
    expect(validateCapitalEvent({ ...ev, id: "e2", verifiedBy: ["guesswork"] })).toBe("verifiedBy");
  });
});
