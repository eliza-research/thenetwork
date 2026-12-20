import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
describe("time answer events", () => {
  test("a malformed member id is not stated as an object", () => {
    const out = describeEvent({ type: "time_answer", at: 0, payload: { memberId: {} } } as never);
    expect(out.text).toBe("A member: other times offered · picked none");
  });
  test("a well-formed id still reads as named", () => {
    const out = describeEvent({ type: "time_answer", at: 0, payload: { memberId: "Ana" } } as never);
    expect(out.text).toBe("Ana: other times offered · picked none");
  });
});
