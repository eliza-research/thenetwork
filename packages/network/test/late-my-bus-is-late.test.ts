import { describe, expect, test } from "vitest";
import { isLateArrivalReport } from "../src/group-late-arrival.ts";

describe("late-my-bus-is-late", () => {
  test("late-my-bus-is-late", () => {
    expect(isLateArrivalReport("My bus is late")).toBe(true);
    expect(isLateArrivalReport("My train is delayed")).toBe(true);
  });
});
