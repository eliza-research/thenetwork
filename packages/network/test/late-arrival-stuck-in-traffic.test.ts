import { describe, expect, it } from "vitest";
import { isLateArrivalReport, parseLateArrivalReport } from "../src/group-late-arrival.ts";

describe("stuck in traffic late-arrival report", () => {
  it("reads stuck in traffic like a delayed train", () => {
    expect(isLateArrivalReport("stuck in traffic")).toBe(true);
    expect(isLateArrivalReport("I'm stuck in traffic")).toBe(true);
    expect(isLateArrivalReport("sorry, stuck in traffic, running late")).toBe(true);
    expect(parseLateArrivalReport("stuck in traffic, about 10 minutes")).toEqual({ isLate: true, etaMinutes: 10 });
    expect(isLateArrivalReport("my train is delayed")).toBe(true);
  });

  it("does not read a past traffic story as a report", () => {
    expect(isLateArrivalReport("stuck in traffic yesterday was awful")).toBe(false);
  });
});
