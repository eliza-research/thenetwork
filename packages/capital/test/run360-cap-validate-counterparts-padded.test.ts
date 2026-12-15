import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-counterparts-padded", () => {
  test("cap-validate-counterparts-padded", () => {
    const ev = { id: "e1", t: 1000, type: "plan_attended", member: "a", planId: "p1", counterparts: [" b "], verifiedBy: ["counterpart"], origin: "member", publicVenue: true };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.counterparts).toEqual(["b"]);
  });
});
