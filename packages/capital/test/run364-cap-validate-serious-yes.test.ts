import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-serious-yes", () => {
  test("cap-validate-serious-yes", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "safety_flag", member: "a", serious: "yes" })).toBeUndefined();
  });
});
