import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-state-dnd-focus", () => {
  test("cap-validate-state-dnd-focus", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "state_changed", member: "a", state: "dnd" })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e2", t: 1, type: "state_changed", member: "a", state: "focus" })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e3", t: 1, type: "state_changed", member: "a", state: "bogus" })).toBeDefined();
  });
});
