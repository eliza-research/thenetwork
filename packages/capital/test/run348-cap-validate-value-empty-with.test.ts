import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-value-empty-with", () => {
  test("cap-validate-value-empty-with", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "value_received", member: "a", with: [] })).toBeDefined();
    expect(validateCapitalEvent({ id: "e2", t: 1, type: "value_received", member: "a", with: ["b"], confirmedBy: ["b"] })).toBeUndefined();
  });
});
