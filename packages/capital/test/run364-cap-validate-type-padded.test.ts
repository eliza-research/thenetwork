import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-type-padded", () => {
  test("cap-validate-type-padded", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: " member_joined ", member: "a", age: 30 })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e2", t: 1, type: "member_joined", member: "a", age: 30 })).toBeUndefined();
  });
});
