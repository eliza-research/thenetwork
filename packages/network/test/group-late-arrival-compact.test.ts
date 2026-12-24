import { describe, expect, it } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

describe("parseLateArrivalReport compact durations", () => {
  it("reads compact minute and hour durations", () => {
    expect(parseLateArrivalReport("running 20m late")).toEqual({ isLate: true, etaMinutes: 20 });
    expect(parseLateArrivalReport("I'll be 45m late")).toEqual({ isLate: true, etaMinutes: 45 });
    expect(parseLateArrivalReport("running 1h late")).toEqual({ isLate: true, etaMinutes: 60 });
    expect(parseLateArrivalReport("running 1h20 late")).toEqual({ isLate: true, etaMinutes: 80 });
    expect(parseLateArrivalReport("running 1h20m late")).toEqual({ isLate: true, etaMinutes: 80 });
    expect(parseLateArrivalReport("running 1h 20m late")).toEqual({ isLate: true, etaMinutes: 80 });
    expect(parseLateArrivalReport("sorry, delayed by 30m")).toEqual({ isLate: true, etaMinutes: 30 });
  });

  it("keeps ordinary durations and rejects non-duration compact forms", () => {
    expect(parseLateArrivalReport("I'll be 20 mins late")).toEqual({ isLate: true, etaMinutes: 20 });
    expect(parseLateArrivalReport("running twenty mins late")).toEqual({ isLate: true, etaMinutes: 20 });
    expect(parseLateArrivalReport("running 1 hour 20 minutes late")).toEqual({ isLate: true, etaMinutes: 80 });
    expect(parseLateArrivalReport("running 20ms late")).toEqual({ isLate: false });
    expect(parseLateArrivalReport("running 1h20x late")).toEqual({ isLate: false });
    expect(parseLateArrivalReport("20m")).toEqual({ isLate: false });
  });
});
