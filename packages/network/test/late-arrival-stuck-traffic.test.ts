import { describe, expect, it } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

describe("stuck-in-traffic late-arrival report", () => {
  it("reads stuck forms like the delayed forms", () => {
    expect(parseLateArrivalReport("stuck in traffic")).toEqual({ isLate: true });
    expect(parseLateArrivalReport("I'm stuck in traffic")).toEqual({ isLate: true });
    expect(parseLateArrivalReport("sorry, stuck in traffic")).toEqual({ isLate: true });
    expect(parseLateArrivalReport("my train is stuck")).toEqual({ isLate: true });
    expect(parseLateArrivalReport("sorry, my bus is stuck")).toEqual({ isLate: true });
  });

  it("keeps history, questions, and third-person stuck mentions unread", () => {
    for (const body of ["stuck in traffic yesterday", "are you stuck in traffic?", "she is stuck in traffic"]) {
      expect(parseLateArrivalReport(body).isLate, body).toBe(false);
    }
  });
});
