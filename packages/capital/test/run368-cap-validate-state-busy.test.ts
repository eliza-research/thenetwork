import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-state-busy", () => {
  test("cap-validate-state-busy", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "state_changed", member: "a", state: "busy" })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e2", t: 1, type: "state_changed", member: "a", state: "do_not_disturb" })).toBeUndefined();
  });
});
