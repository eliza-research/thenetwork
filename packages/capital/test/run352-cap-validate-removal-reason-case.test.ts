import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-removal-reason-case", () => {
  test("cap-validate-removal-reason-case", () => {
    const ev = { id: "e1", t: 1000, type: "member_removed", member: "a", reason: "Serious_Abuse" };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.reason).toBe("serious_abuse");
    expect(validateCapitalEvent({ ...ev, id: "e2", reason: "boredom" })).toBe("reason");
    const padded = { ...ev, id: "e3", reason: " Serious_Abuse " }; expect(validateCapitalEvent(padded)).toBeUndefined(); expect(padded.reason).toBe("serious_abuse");
    expect(validateCapitalEvent(Object.freeze({ ...ev, id: "e4", reason: "Serious_Abuse" }))).toBe("reason");
    expect(validateCapitalEvent(Object.freeze({ ...ev, id: "e5", reason: "serious_abuse" }))).toBeUndefined();
  });
});
