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
