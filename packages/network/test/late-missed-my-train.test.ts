import { describe, expect, test } from "vitest";
import { isLateArrivalReport, parseLateArrivalReport } from "../src/group-late-arrival.ts";

describe("late missed my train", () => {
  test("late missed my train", () => {
    expect(isLateArrivalReport("I missed my train")).toBe(true);
    expect(parseLateArrivalReport("My meeting ran over").isLate).toBe(true);
    expect(isLateArrivalReport("My train is delayed")).toBe(true);
  });
});
