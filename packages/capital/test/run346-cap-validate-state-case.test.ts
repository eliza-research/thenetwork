import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-state-case", () => {
  test("cap-validate-state-case", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1000, type: "state_changed", member: "a", state: " Paused " })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e1", t: 1000, type: "state_changed", member: "a", state: "paused" })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e1", t: 1000, type: "state_changed", member: "a", state: "gone" })).toBe("state");
  });
});
