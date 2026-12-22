import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (members: unknown) => ({ type: "gate_reason", at: 0, payload: { members, reason: "no_capacity" } }) as never;
describe("gate reason members in event lines", () => {
  test("blank or null members do not pad the line", () => {
    expect(describeEvent(row(["  "])).text).toBe("Engine proposal not started: no capacity");
    expect(describeEvent(row([null, null])).text).toBe("Engine proposal not started: no capacity");
    expect(describeEvent(row(["a", "  ", "b"])).text).toBe("Engine proposal for a + b not started: no capacity");
  });
  test("the same member listed twice is stated once, real members unchanged", () => {
    expect(describeEvent(row(["a", "a"])).text).toBe("Engine proposal for a not started: no capacity");
    expect(describeEvent(row(["a", "b"])).text).toBe("Engine proposal for a + b not started: no capacity");
    expect(describeEvent(row([])).text).toBe("Engine proposal not started: no capacity");
  });
});
