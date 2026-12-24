import { describe, expect, it } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

describe("flight-delayed late-arrival report", () => {
  it("reads flight and plane delays like train delays", () => {
    expect(parseLateArrivalReport("my flight is delayed")).toEqual({ isLate: true });
    expect(parseLateArrivalReport("my plane is delayed")).toEqual({ isLate: true });
    expect(parseLateArrivalReport("flight delayed")).toEqual({ isLate: true });
    expect(parseLateArrivalReport("sorry, my flight is delayed")).toEqual({ isLate: true });
  });

  it("keeps non-delay transport mentions unread", () => {
    for (const body of ["my flight is on time", "my flight lands at 7", "the flight was great"]) {
      expect(parseLateArrivalReport(body).isLate).toBe(false);
    }
  });
});

describe("contracted transport-delay late-arrival report", () => {
  it("reads \"my flight's delayed\" like \"my flight is delayed\"", () => {
    expect(parseLateArrivalReport("my flight's delayed")).toEqual({ isLate: true });
    expect(parseLateArrivalReport("my flight's delayed by 20 minutes")).toEqual({ isLate: true, etaMinutes: 20 });
    expect(parseLateArrivalReport("sorry, my train’s delayed by twenty minutes")).toEqual({ isLate: true, etaMinutes: 20 });
    expect(parseLateArrivalReport("bus's delayed by an hour")).toEqual({ isLate: true, etaMinutes: 60 });
  });

  it("keeps third-person, conditional, and on-time transport mentions unread", () => {
    for (const body of ["her flight's delayed", "if my flight's delayed, start without me", "my flight's on time", "my flight was delayed"]) {
      expect(parseLateArrivalReport(body).isLate).toBe(false);
    }
  });
});
