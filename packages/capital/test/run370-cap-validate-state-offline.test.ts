import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-state-offline", () => {
  test("cap-validate-state-offline", () => {
    expect(validateCapitalEvent({ id: "e1", t: 1, type: "state_changed", member: "a", state: "offline" })).toBeUndefined();
    expect(validateCapitalEvent({ id: "e2", t: 1, type: "state_changed", member: "a", state: "online" })).toBeUndefined();
  });
});
