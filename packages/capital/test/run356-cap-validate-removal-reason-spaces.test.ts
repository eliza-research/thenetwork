import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-removal-reason-spaces", () => {
  test("cap-validate-removal-reason-spaces", () => {
    const ev = { id: "e1", t: 1000, type: "member_removed", member: "a", reason: "serious abuse" };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.reason).toBe("serious_abuse");
  });
});
