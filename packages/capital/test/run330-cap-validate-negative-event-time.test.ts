import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-negative-event-time", () => {
  test("cap-validate-negative-event-time", () => {
    expect(validateCapitalEvent({ id: "e1", t: -1, type: "member_joined", member: "m1", age: 30 })).toContain("t must");
    expect(validateCapitalEvent({ id: "e1", t: 0, type: "member_joined", member: "m1", age: 30 })).toBeUndefined();
  });
});
