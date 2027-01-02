import { describe, expect, it } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

describe("flight-delayed late-arrival report", () => {
  it("reads flight and plane delays like train delays", () => {
    expect(parseLateArrivalReport("my flight is delayed")).toEqual({ isLate: true });
    expect(parseLateArrivalReport("my plane is delayed")).toEqual({ isLate: true });
    expect(parseLateArrivalReport("flight delayed")).toEqual({ isLate: true });
    expect(parseLateArrivalReport("sorry, my flight is delayed")).toEqual({ isLate: true });
  });

  it("reads the contracted 's form like the is form", () => {
    expect(parseLateArrivalReport("my flight's delayed")).toEqual({ isLate: true });
    expect(parseLateArrivalReport("my flight\u2019s delayed")).toEqual({ isLate: true });
    expect(parseLateArrivalReport("sorry, my train's delayed")).toEqual({ isLate: true });
    expect(parseLateArrivalReport("my bus's delayed by 20 minutes")).toEqual({ isLate: true, etaMinutes: 20 });
    expect(parseLateArrivalReport("plane's delayed")).toEqual({ isLate: true });
  });

  it("keeps non-delay transport mentions unread", () => {
    for (const body of ["my flight is on time", "my flight lands at 7", "the flight was great", "my flight's on time", "my flight's delay is annoying"]) {
      expect(parseLateArrivalReport(body).isLate).toBe(false);
    }
  });
});
