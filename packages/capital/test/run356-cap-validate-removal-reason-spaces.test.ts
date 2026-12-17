import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-removal-reason-spaces", () => {
  test("cap-validate-removal-reason-spaces", () => {
    const ev = { id: "e1", t: 1000, type: "member_removed", member: "a", reason: "serious abuse" };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.reason).toBe("serious_abuse");
    const hyphen = { id: "e2", t: 1000, type: "member_removed", member: "a", reason: "serious-abuse" };
    expect(validateCapitalEvent(hyphen)).toBeUndefined();
    expect(hyphen.reason).toBe("serious_abuse");
    const doubled = { id: "e3", t: 1000, type: "member_removed", member: "a", reason: "serious--abuse" };
    expect(validateCapitalEvent(doubled)).toContain("reason");
    expect(doubled.reason).toBe("serious--abuse");
    const unknown = { id: "e4", t: 1000, type: "member_removed", member: "a", reason: "bogus value" };
    expect(validateCapitalEvent(unknown)).toContain("reason");
    expect(unknown.reason).toBe("bogus value");
    const failing = { id: "e5", t: 1000, type: "member_removed", member: "", reason: "serious abuse" };
    expect(validateCapitalEvent(failing)).toContain("member");
    expect(failing.reason).toBe("serious abuse");
  });
});
