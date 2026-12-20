import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
describe("plan probe unavailable events", () => {
  test("a malformed member id is not stated as an object", () => {
    const out = describeEvent({ type: "plan_probe_unavailable", at: 0, payload: { memberId: {} } } as never);
    expect(out.text.startsWith("A member: the plan invitation never went out")).toBe(true);
  });
  test("a blank member id is not stated as empty", () => {
    const out = describeEvent({ type: "plan_probe_unavailable", at: 0, payload: { memberId: "  " } } as never);
    expect(out.text.startsWith("A member:")).toBe(true);
  });
  test("a well-formed id still reads as named", () => {
    const out = describeEvent({ type: "plan_probe_unavailable", at: 0, payload: { memberId: "Ana" } } as never);
    expect(out.text.startsWith("Ana: the plan invitation")).toBe(true);
  });
});
