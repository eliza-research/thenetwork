import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-abuse-kind-case", () => {
  test("cap-validate-abuse-kind-case", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1000, type: "abuse_confirmed", member: "a", kind: "Spam" })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e2", t: 1000, type: "abuse_confirmed", member: "a", kind: "spam" })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e3", t: 1000, type: "abuse_confirmed", member: "a", kind: "rudeness" })).toBe("kind");
    const ev = { id: "e4", t: 1000, type: "abuse_confirmed", member: "a", kind: " Spam " }; expect(validateCapitalEvent(ev)).toBeUndefined(); expect(ev.kind).toBe("spam");
    expect(validateCapitalEvent(Object.freeze({ id: "e5", t: 1000, type: "abuse_confirmed", member: "a", kind: "Spam" }))).toBe("kind");
    expect(validateCapitalEvent(Object.freeze({ id: "e6", t: 1000, type: "abuse_confirmed", member: "a", kind: "spam" }))).toBeUndefined();
  });
});
