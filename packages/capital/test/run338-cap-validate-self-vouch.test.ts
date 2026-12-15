import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-self-vouch", () => {
  test("cap-validate-self-vouch", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "member_joined", member: "a", age: 30, vouchedBy: "a" })).toBeDefined();
    expect(validateCapitalEvent({ id: "e2", t: 1, type: "member_joined", member: "a", age: 30, vouchedBy: "b" })).toBeUndefined();
  });
});
