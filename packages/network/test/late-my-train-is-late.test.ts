import { describe, expect, test } from "vitest";
import { isLateArrivalReport } from "../src/group-late-arrival.ts";

describe("late-my-train-is-late", () => {
  test("late-my-train-is-late", () => {
    expect(isLateArrivalReport("My train is late")).toBe(true);
    expect(isLateArrivalReport("My train is delayed")).toBe(true);
  });
});
