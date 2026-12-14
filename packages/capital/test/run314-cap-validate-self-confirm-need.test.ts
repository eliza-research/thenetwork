import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-self-confirm-need", () => {
  test("cap-validate-self-confirm-need", () => {
    expect(validateCapitalEvent({ id: "e1", t: 0, type: "need_answered", member: "m1", needId: "n1", confirmedBy: "m1" })).toBeDefined();
    expect(validateCapitalEvent({ id: "e1", t: 0, type: "need_answered", member: "m1", needId: "n1", confirmedBy: "staff" })).toBeUndefined();
  });
});
