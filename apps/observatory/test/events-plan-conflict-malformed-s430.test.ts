import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
describe("plan conflict events", () => {
  test("a malformed member id is not stated as empty", () => {
    const out = describeEvent({ type: "plan_conflict", at: 0, payload: { memberId: [] } } as never);
    expect(out.text).toContain("A member was left out at booking");
  });
  test("a well-formed id still reads as named", () => {
    const out = describeEvent({ type: "plan_conflict", at: 0, payload: { memberId: "Ana" } } as never);
    expect(out.text).toContain("Ana was left out at booking");
  });
});
