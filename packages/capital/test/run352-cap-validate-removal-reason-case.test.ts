import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-removal-reason-case", () => {
  test("cap-validate-removal-reason-case", () => {
    const ev = { id: "e1", t: 1000, type: "member_removed", member: "a", reason: "Serious_Abuse" };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.reason).toBe("serious_abuse");
    expect(validateCapitalEvent({ ...ev, id: "e2", reason: "boredom" })).toBe("reason");
  });
});
