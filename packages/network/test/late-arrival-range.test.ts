import { describe, expect, test } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

describe("parseLateArrivalReport stated ranges", () => {
  test("a range reads as a late report at its upper bound", () => {
    expect(parseLateArrivalReport("running 10-15 minutes late")).toEqual({ isLate: true, etaMinutes: 15 });
    expect(parseLateArrivalReport("running 10 to 15 minutes late")).toEqual({ isLate: true, etaMinutes: 15 });
    expect(parseLateArrivalReport("running ten to fifteen minutes late")).toEqual({ isLate: true, etaMinutes: 15 });
  });

  test("a single amount and a plain late report still read as before", () => {
    expect(parseLateArrivalReport("running 10 minutes late")).toEqual({ isLate: true, etaMinutes: 10 });
    expect(parseLateArrivalReport("running late")).toEqual({ isLate: true });
    expect(parseLateArrivalReport("see you at 10-15 minutes")).toEqual({ isLate: false });
  });
});
