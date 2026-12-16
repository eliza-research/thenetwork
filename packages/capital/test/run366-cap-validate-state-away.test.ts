import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-state-away", () => {
  test("cap-validate-state-away", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "state_changed", member: "a", state: "away" })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e2", t: 1, type: "state_changed", member: "a", state: "inactive" })).toBeUndefined();
  });
});
