import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
describe("abuse disclosed events", () => {
  test("a malformed member id is not stated as an object", () => {
    const out = describeEvent({ type: "abuse_disclosed", at: 0, payload: { memberId: {}, kinds: ["threats"] } } as never);
    expect(out.text).toBe("A member told us about harm by someone else (threats)");
  });
  test("a well-formed id still reads as named", () => {
    const out = describeEvent({ type: "abuse_disclosed", at: 0, payload: { memberId: "Ana", kinds: ["threats"] } } as never);
    expect(out.text).toBe("Ana told us about harm by someone else (threats)");
  });
});
