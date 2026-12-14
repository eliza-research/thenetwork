import { describe, expect, test } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

describe("late-arrival compound hour/minute amounts", () => {
  test("a compound amount without the minutes unit reads the same total", () => {
    expect(parseLateArrivalReport("1 hour 15 late")).toEqual({ isLate: true, etaMinutes: 75 });
    expect(parseLateArrivalReport("one hour fifteen late")).toEqual({ isLate: true, etaMinutes: 75 });
    expect(parseLateArrivalReport("sorry, I'll be 2 hours 5 late")).toEqual({ isLate: true, etaMinutes: 90 });
    expect(parseLateArrivalReport("running 1 hour twenty-five behind schedule"))
      .toEqual({ isLate: true, etaMinutes: 85 });
  });

  test("the spelled-out unit still reads the same", () => {
    expect(parseLateArrivalReport("1 hour 15 minutes late")).toEqual({ isLate: true, etaMinutes: 75 });
  });
});
