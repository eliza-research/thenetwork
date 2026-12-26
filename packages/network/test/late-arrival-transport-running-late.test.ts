import { describe, expect, it } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

describe("transport running late report", () => {
  it("reads a stated transport delay like the delayed form", () => {
    expect(parseLateArrivalReport("my train is running 10 minutes late")).toEqual({ isLate: true, etaMinutes: 10 });
    expect(parseLateArrivalReport("my bus is 10 minutes late")).toEqual({ isLate: true, etaMinutes: 10 });
    expect(parseLateArrivalReport("sorry, my flight is running half an hour late")).toEqual({ isLate: true, etaMinutes: 30 });
    expect(parseLateArrivalReport("my train is delayed by 10 minutes")).toEqual({ isLate: true, etaMinutes: 10 });
  });

  it("keeps on-time, past, and third-person transport mentions unread", () => {
    for (const body of ["my train is on time", "my train was running 10 minutes late", "her train is running 10 minutes late"]) {
      expect(parseLateArrivalReport(body).isLate).toBe(false);
    }
  });
});
