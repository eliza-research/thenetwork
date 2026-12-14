import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("capital-validate-control-id", () => {
  test("capital-validate-control-id", () => {
    expect(validateCapitalEvent({ id: "e\n1", t: 1, type: "help_asked", member: "m1" })).toBeDefined();
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "help_asked", member: "m1" })).toBeUndefined();
  });
});
