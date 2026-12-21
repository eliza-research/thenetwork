import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
describe("guard blocked events", () => {
  test("a malformed kind and reason are not stated as objects", () => {
    const out = describeEvent({ type: "guard_blocked", at: 0, payload: { kind: {}, reasons: [{}] } } as never);
    expect(out.text).toBe("Leak guard stopped a message (leak): no replacement");
  });
  test("a blank kind and reason are not stated as empty", () => {
    const out = describeEvent({ type: "guard_blocked", at: 0, payload: { kind: "  ", reasons: ["  "] } } as never);
    expect(out.text).toBe("Leak guard stopped a message (leak): no replacement");
  });
  test("well-formed kind and reasons still read as stated", () => {
    const out = describeEvent({ type: "guard_blocked", at: 0, payload: { kind: "phone_number", reasons: ["digits", "name"], fallback: true } } as never);
    expect(out.text).toBe("Leak guard stopped a phone number (digits, name): a generic replacement was prepared");
  });
});
