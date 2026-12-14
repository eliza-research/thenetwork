import { describe, expect, test } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

describe("parseLateArrivalReport transport is late", () => {
  test("a late train, flight, or bus reads like a delayed one", () => {
    expect(parseLateArrivalReport("my train is delayed")).toEqual({ isLate: true });
    expect(parseLateArrivalReport("my train is late")).toEqual({ isLate: true });
    expect(parseLateArrivalReport("my flight is late")).toEqual({ isLate: true });
    expect(parseLateArrivalReport("sorry, my bus is late")).toEqual({ isLate: true });
  });

  test("a negated, questioned, or someone else's late transport is not a report", () => {
    for (const body of ["my train is not late", "is my train late?", "your train is late", "my train is on time"]) {
      expect(parseLateArrivalReport(body).isLate).toBe(false);
    }
  });
});
