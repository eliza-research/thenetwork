import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
describe("probe unclear events", () => {
  test("a malformed member id is not stated as an object", () => {
    const out = describeEvent({ type: "probe_unclear", at: 0, payload: { memberId: {} } } as never);
    expect(out.text).toBe("A member: probe answer unclear; asked again, nothing booked");
  });
  test("a well-formed id still reads as named", () => {
    const out = describeEvent({ type: "probe_unclear", at: 0, payload: { memberId: "Ana" } } as never);
    expect(out.text).toBe("Ana: probe answer unclear; asked again, nothing booked");
  });
});
