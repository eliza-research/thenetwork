import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
describe("probe answer events", () => {
  test("a malformed member id is not stated as an object", () => {
    const out = describeEvent({ type: "probe_answer", at: 0, payload: { memberId: {}, yes: true } } as never);
    expect(out.text).toBe("A member: available");
  });
  test("a well-formed id still reads as named", () => {
    const out = describeEvent({ type: "probe_answer", at: 0, payload: { memberId: "Ana", yes: true } } as never);
    expect(out.text).toBe("Ana: available");
  });
});
