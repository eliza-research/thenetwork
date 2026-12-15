import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-fraud-single-member", () => {
  test("cap-fraud-single-member", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "fraud_confirmed", members: ["a"] })).toBeDefined();
    expect(validateCapitalEvent({ id: "e2", t: 1, type: "fraud_confirmed", members: ["a", "b"] })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e3", t: 1, type: "fraud_confirmed", members: ["a", "a"] })).toBeDefined(); expect(validateCapitalEvent({ id: "e4", t: 1, type: "fraud_confirmed", members: ["a", "b", "a"] })).toBeUndefined();
  });
});
