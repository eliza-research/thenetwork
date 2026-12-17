import { describe, expect, test } from "vitest";
import { validateCapitalEvent } from "../src/validate.ts";

describe("cap-validate-time-string", () => {
  test("cap-validate-time-string", () => {
    const ev = { id: "e1", t: "1000", type: "member_activated", member: "a" };
    expect(validateCapitalEvent(ev)).toBeUndefined();
    expect(ev.t).toBe(1000);
    expect(validateCapitalEvent({ id: "e2", t: "soon", type: "member_activated", member: "a" })).toBeDefined();
    const fractional = { id: "e3", t: "1000.5", type: "member_activated", member: "a" };
    expect(validateCapitalEvent(fractional)).toBeUndefined();
    expect(fractional.t).toBe(1000.5);
    const exponent = { id: "e4", t: "1e3", type: "member_activated", member: "a" };
    expect(validateCapitalEvent(exponent)).toBeUndefined();
    expect(exponent.t).toBe(1000);
    const huge = { id: "e5", t: "99999999999999999999", type: "member_activated", member: "a" };
    expect(validateCapitalEvent(huge)).toBeDefined();
    expect(huge.t).toBe("99999999999999999999");
    const failing = { id: "e6", t: "1000", type: "member_activated", member: "" };
    expect(validateCapitalEvent(failing)).toBeDefined();
    expect(failing.t).toBe("1000");
  });
});
