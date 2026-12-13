import { describe, expect, test } from "vitest";
import { isLateArrivalReport } from "../src/group-late-arrival.ts";

describe("late-traffic-is-a-nightmare", () => {
  test("late-traffic-is-a-nightmare", () => {
    expect(isLateArrivalReport("Traffic is a nightmare")).toBe(true);
    expect(isLateArrivalReport("My train is delayed")).toBe(true);
  });
});
