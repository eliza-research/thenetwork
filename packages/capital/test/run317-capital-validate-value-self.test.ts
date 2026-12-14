import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("capital-validate-value-self", () => {
  test("capital-validate-value-self", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "value_received", member: "m1", with: ["m1"] })).toBeDefined();
  });
});
