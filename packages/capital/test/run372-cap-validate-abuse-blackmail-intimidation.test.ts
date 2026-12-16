import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-abuse-blackmail-intimidation", () => {
  test("cap-validate-abuse-blackmail-intimidation", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "abuse_confirmed", member: "a", kind: "blackmail" })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e2", t: 1, type: "abuse_confirmed", member: "a", kind: "intimidation" })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e3", t: 1, type: "abuse_confirmed", member: "a", kind: "bogus" })).toBeDefined();
  });
});
