import { describe, expect, test } from "vitest";
import { isLateArrivalReport, parseLateArrivalReport } from "../src/group-late-arrival.ts";

describe("late stuck at work", () => {
  test("late stuck at work", () => {
    expect(isLateArrivalReport("I'm stuck at work")).toBe(true);
    expect(parseLateArrivalReport("Held up in a meeting").isLate).toBe(true);
    expect(isLateArrivalReport("My train is delayed")).toBe(true);
  });
});
