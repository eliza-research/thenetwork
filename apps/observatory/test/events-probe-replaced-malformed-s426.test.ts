import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
describe("probe replaced events", () => {
  test("a malformed outgoing id is not stated as an object", () => {
    const out = describeEvent({ type: "probe_replaced", at: 0, payload: { out: {}, in: "Bo" } } as never);
    expect(out.text).toBe("Swapped a member for Bo");
  });
  test("a blank substitute reads as no substitute, and valid ids still read as named", () => {
    expect(describeEvent({ type: "probe_replaced", at: 0, payload: { out: "Ana", in: "  " } } as never).text)
      .toBe("Ana left; the group goes on with no substitute");
    expect(describeEvent({ type: "probe_replaced", at: 0, payload: { out: "Ana", in: "Bo" } } as never).text)
      .toBe("Swapped Ana for Bo");
  });
});
