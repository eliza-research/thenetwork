import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-origin-case", () => {
  test("cap-validate-origin-case", () => {
    const ev = { id: "e1", t: 1000, type: "plan_attended", member: "a", planId: "p1", counterparts: ["b"], verifiedBy: ["counterpart"], origin: "Member", publicVenue: true };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.origin).toBe("member");
    expect(validateCapitalEvent({ ...ev, id: "e2", origin: "algorithm" })).toBe("origin");
    const padded = { ...ev, id: "e3", origin: " Member " }; expect(validateCapitalEvent(padded)).toBeUndefined(); expect(padded.origin).toBe("member");
    expect(validateCapitalEvent(Object.freeze({ ...ev, id: "e4", origin: "Member" }))).toBe("origin");
    expect(validateCapitalEvent(Object.freeze({ ...ev, id: "e5", origin: "member" }))).toBeUndefined();
  });
});
