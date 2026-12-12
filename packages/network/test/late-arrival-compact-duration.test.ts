import { describe, expect, test } from "vitest";
import { parseLateArrivalEtaMinutes, parseLateArrivalReport } from "../src/group-late-arrival.ts";

describe("late-arrival compact durations", () => {
  test("compact h/m durations read as their minutes", () => {
    expect(parseLateArrivalReport("running 1h30 late")).toEqual({ isLate: true, etaMinutes: 90 });
    expect(parseLateArrivalReport("45m late")).toEqual({ isLate: true, etaMinutes: 45 });
    expect(parseLateArrivalReport("running 1h late")).toEqual({ isLate: true, etaMinutes: 60 });
    expect(parseLateArrivalEtaMinutes("in 1h15m")).toBe(75);
  });

  test("clock times and ordinary text are not late reports", () => {
    expect(parseLateArrivalReport("meet at 7pm")).toEqual({ isLate: false });
    expect(parseLateArrivalReport("running 20 minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
  });
});
