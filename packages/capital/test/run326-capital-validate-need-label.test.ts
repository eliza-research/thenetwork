import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("capital-validate-need-label", () => {
  test("capital-validate-need-label", () => {
    const base = { id: "e1", t: 1, type: "need_answered", member: "m", needId: "n1", confirmedBy: "p" }; expect(validateCapitalEvent({ ...base, label: "   " })).toBe("label"); expect(validateCapitalEvent({ ...base, label: "dinner\u0007club" })).toBe("label");
    const base2 = { id: "e1", t: 1, type: "need_answered", member: "m", needId: "n1", confirmedBy: "p" }; expect(validateCapitalEvent({ ...base2, label: "dinner club" })).toBeUndefined(); expect(validateCapitalEvent(base2)).toBeUndefined();
  });
});
