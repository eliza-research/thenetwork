import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-type-camel", () => {
  test("cap-validate-type-camel", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "memberJoined", member: "a", age: 30 })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e2", t: 1, type: "planAttended", member: "a", planId: "p1", counterparts: ["b"], verifiedBy: ["counterpart"], origin: "engine", publicVenue: true })).toBeUndefined();
  });
});
