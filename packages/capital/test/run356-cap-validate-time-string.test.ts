import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-time-string", () => {
  test("cap-validate-time-string", () => {
    const ev = { id: "e1", t: "1000", type: "member_activated", member: "a" };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.t).toBe(1000);
    expect(validateCapitalEvent({ id: "e2", t: "soon", type: "member_activated", member: "a" })).toBeDefined();
  });
});
