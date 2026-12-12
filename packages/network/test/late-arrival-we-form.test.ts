import { describe, expect, it } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

describe("we-form late-arrival report", () => {
  it("reads we forms like the I forms", () => {
    expect(parseLateArrivalReport("we're running late")).toEqual({ isLate: true });
    expect(parseLateArrivalReport("we are running late")).toEqual({ isLate: true });
    expect(parseLateArrivalReport("we'll be late")).toEqual({ isLate: true });
    expect(parseLateArrivalReport("we will be 20 minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
    expect(parseLateArrivalReport("we are 20 minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
    expect(parseLateArrivalReport("sorry, we're late")).toEqual({ isLate: true });
  });

  it("keeps non-late we forms unread", () => {
    for (const body of ["we are not late", "we're on time", "we are here", "we'll be there at 7"]) {
      expect(parseLateArrivalReport(body).isLate).toBe(false);
    }
  });
});
