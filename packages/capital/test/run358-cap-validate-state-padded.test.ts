import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-state-padded", () => {
  test("cap-validate-state-padded", () => {
    const ev = { id: "e1", t: 1000, type: "state_changed", member: "a", state: " quiet " };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.state).toBe("quiet");
  });
});
