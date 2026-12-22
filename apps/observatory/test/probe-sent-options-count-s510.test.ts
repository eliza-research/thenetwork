import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (options: unknown) => ({ type: "probe_sent", at: 0, payload: { options } }) as never;
describe("probe-sent option counts in event lines", () => {
  test("a zero, negative, fractional, or non-finite count is not stated as time options", () => {
    expect(describeEvent(row(0)).text).toBe("Probe sent");
    expect(describeEvent(row(-2)).text).toBe("Probe sent");
    expect(describeEvent(row(1.5)).text).toBe("Probe sent");
    expect(describeEvent(row(Number.NaN)).text).toBe("Probe sent");
  });
  test("a real count is still stated, singular for one", () => {
    expect(describeEvent(row(1)).text).toBe("Probe sent with 1 time option");
    expect(describeEvent(row(3)).text).toBe("Probe sent with 3 time options");
  });
});
