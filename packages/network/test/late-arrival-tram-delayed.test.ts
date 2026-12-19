import { describe, expect, it } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

describe("tram-delayed late-arrival report", () => {
  it("reads a tram delay like a train delay", () => {
    expect(parseLateArrivalReport("my tram is delayed")).toEqual({ isLate: true });
    expect(parseLateArrivalReport("sorry, my tram is delayed")).toEqual({ isLate: true });
    expect(parseLateArrivalReport("my train is delayed")).toEqual({ isLate: true });
  });

  it("keeps non-delay tram mentions unread", () => {
    for (const body of ["my tram is on time", "the tram was great"]) {
      expect(parseLateArrivalReport(body).isLate).toBe(false);
    }
  });
});
