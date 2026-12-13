import { describe, expect, test } from "vitest";
import { isLateArrivalReport, parseLateArrivalReport } from "../src/group-late-arrival.ts";

describe("late stuck train", () => {
  test("stuck on the train / train is stuck is late", () => {
    expect(isLateArrivalReport("Stuck on the train")).toBe(true);
    expect(parseLateArrivalReport("My train is stuck").isLate).toBe(true);
    expect(isLateArrivalReport("My train is delayed")).toBe(true);
  });
});
