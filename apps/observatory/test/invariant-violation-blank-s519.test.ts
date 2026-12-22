import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: unknown) => ({ type: "invariant_violation", at: 0, payload }) as never;
describe("invariant violation rule in event lines", () => {
  test("blank or missing rule is stated as unspecified, not blank", () => {
    expect(describeEvent(row({})).text).toBe("Invariant violation: unspecified");
    expect(describeEvent(row({ rule: "" })).text).toBe("Invariant violation: unspecified");
    expect(describeEvent(row({ rule: "  " })).text).toBe("Invariant violation: unspecified");
    expect(describeEvent(row({ rule: "_" })).text).toBe("Invariant violation: unspecified");
  });
  test("real rule is unchanged", () => {
    expect(describeEvent(row({ rule: "double_booking" })).text).toBe("Invariant violation: double booking");
  });
});
