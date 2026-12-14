import { describe, expect, test } from "vitest";
import { parseNaturalReschedule } from "../src/rescheduling.ts";

describe("parseNaturalReschedule move to a day", () => {
  const opts = { nowMs: Date.UTC(2026, 9, 5, 17), tz: "America/New_York", originalAt: Date.UTC(2026, 9, 10, 17) };
  const expected = { kind: "request", originalAt: opts.originalAt, proposedAt: Date.UTC(2026, 9, 11, 18) };

  test("the bare move-to-a-day form reads like move it to that day", () => {
    expect(parseNaturalReschedule("can we move it to Sunday at 2pm", opts)).toEqual(expected);
    expect(parseNaturalReschedule("can we move to Sunday at 2pm", opts)).toEqual(expected);
    expect(parseNaturalReschedule("could we shift to Sunday at 2pm?", opts)).toEqual(expected);
  });

  test("moving to a place, or a refused move, is not a reschedule", () => {
    expect(parseNaturalReschedule("can we move to Brooklyn on Sunday at 2pm", opts)).toBeUndefined();
    expect(parseNaturalReschedule("don't move to Sunday at 2pm", opts)).toBeUndefined();
  });
});
