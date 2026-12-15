import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-verification-case", () => {
  test("cap-validate-verification-case", () => {
    const ev = { id: "e1", t: 1000, type: "plan_attended", member: "a", planId: "p1", counterparts: ["b"], verifiedBy: ["Counterpart"], origin: "member", publicVenue: true };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.verifiedBy).toEqual(["counterpart"]);
    expect(validateCapitalEvent({ ...ev, id: "e2", verifiedBy: ["guesswork"] })).toBe("verifiedBy");
    const mixed = { ...ev, id: "e3", verifiedBy: ["Counterpart", "guesswork"] }; expect(validateCapitalEvent(mixed)).toBe("verifiedBy"); expect(mixed.verifiedBy).toEqual(["Counterpart", "guesswork"]);
    expect(validateCapitalEvent({ ...ev, id: "e4", verifiedBy: Object.freeze(["Counterpart"]) })).toBe("verifiedBy");
    expect(validateCapitalEvent({ ...ev, id: "e5", verifiedBy: Object.freeze(["counterpart"]) })).toBeUndefined();
  });
});
