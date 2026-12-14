import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-self-help", () => {
  test("cap-validate-self-help", () => {
    expect(validateCapitalEvent({ id: "e1", t: 0, type: "help_given", helper: "m1", recipient: "m1", helpId: "h1" })).toBeDefined();
    expect(validateCapitalEvent({ id: "e1", t: 0, type: "help_given", helper: "m1", recipient: "m2", helpId: "h1" })).toBeUndefined();
  });
});
