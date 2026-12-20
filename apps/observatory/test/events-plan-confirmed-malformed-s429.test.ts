import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
describe("plan confirmed events", () => {
  test("a malformed member id is not stated as empty", () => {
    const out = describeEvent({ type: "plan_confirmed", at: 0, payload: { memberId: [] } } as never);
    expect(out.text).toBe("A member confirmed the booked plan");
  });
  test("a well-formed id still reads as named", () => {
    const out = describeEvent({ type: "plan_confirmed", at: 0, payload: { memberId: "Ana" } } as never);
    expect(out.text).toBe("Ana confirmed the booked plan");
  });
});
