import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-declined-plan-padded", () => {
  test("cap-validate-declined-plan-padded", () => {
    const ev = { id: "e1", t: 1000, type: "declined", member: "a", planId: " p1 " };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.planId).toBe("p1");
  });
});
