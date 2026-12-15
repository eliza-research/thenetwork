import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-need-staff-case", () => {
  test("cap-validate-need-staff-case", () => {
    const ev = { id: "e1", t: 1000, type: "need_answered", member: "a", needId: "n1", confirmedBy: "Staff" };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.confirmedBy).toBe("staff");
    const byMember = { ...ev, id: "e2", confirmedBy: "b" };
    expect(validateCapitalEvent(byMember)).toBeUndefined();
    expect(byMember.confirmedBy).toBe("b");
  });
});
