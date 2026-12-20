import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
describe("booked cancelled events", () => {
  test("a malformed member id is not stated as an object", () => {
    const out = describeEvent({ type: "booked_cancelled", at: 0, payload: { memberId: [], told: true } } as never);
    expect(out.text).toBe("A member called off the booked plan (told us); the others hear it is off, not why");
  });
  test("a well-formed id still reads as named", () => {
    const out = describeEvent({ type: "booked_cancelled", at: 0, payload: { memberId: "Ana", told: false } } as never);
    expect(out.text).toBe("Ana called off the booked plan (no reply to us); the others hear it is off, not why");
  });
});
