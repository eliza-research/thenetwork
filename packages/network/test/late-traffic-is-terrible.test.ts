import { describe, expect, test } from "vitest";
import { isLateArrivalReport } from "../src/group-late-arrival.ts";

describe("late-traffic-is-terrible", () => {
  test("late-traffic-is-terrible", () => {
    expect(isLateArrivalReport("Traffic is terrible")).toBe(true);
    expect(isLateArrivalReport("My train is delayed")).toBe(true);
  });
});
