import { describe, expect, it } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

describe("parseLateArrivalReport train running late", () => {
  it("reads the running-late transport form with its ETA", () => {
    expect(parseLateArrivalReport("my train is running 20 minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
    expect(parseLateArrivalReport("sorry, my bus is running late")).toEqual({ isLate: true });
    expect(parseLateArrivalReport("my train is delayed")).toEqual({ isLate: true });
  });
  it("controls: running on time is not a late report", () => {
    expect(parseLateArrivalReport("my train is running on time")).toEqual({ isLate: false });
  });
});
