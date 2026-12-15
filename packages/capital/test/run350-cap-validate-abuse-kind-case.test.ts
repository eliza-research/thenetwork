import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-abuse-kind-case", () => {
  test("cap-validate-abuse-kind-case", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1000, type: "abuse_confirmed", member: "a", kind: "Spam" })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e2", t: 1000, type: "abuse_confirmed", member: "a", kind: "spam" })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e3", t: 1000, type: "abuse_confirmed", member: "a", kind: "rudeness" })).toBe("kind");
  });
});
