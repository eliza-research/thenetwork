import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
describe("minor reported events", () => {
  test("malformed member and reporter ids are not stated as objects", () => {
    const out = describeEvent({ type: "minor_reported", at: 0, payload: { memberId: {}, by: [] } } as never);
    expect(out.text).toBe("A member reported as under 18: out of matching until staff review");
  });
  test("well-formed ids still read as named", () => {
    const out = describeEvent({ type: "minor_reported", at: 0, payload: { memberId: "Ana", by: "Bo" } } as never);
    expect(out.text).toBe("Ana reported as under 18 by Bo: out of matching until staff review");
  });
});
