import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-fraud-duplicate-members", () => {
  test("cap-fraud-duplicate-members", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "fraud_confirmed", members: ["a", "a"] })).toBeDefined();
    expect(validateCapitalEvent({ id: "e2", t: 1, type: "fraud_confirmed", members: ["a", "b"] })).toBeUndefined();
  });
});
