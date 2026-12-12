import { describe, expect, it } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

describe("amount-first delayed late-arrival reports", () => {
  it("reads amount-first delayed forms like the delayed-by form", () => {
    expect(parseLateArrivalReport("20 minutes delayed")).toEqual({ isLate: true, etaMinutes: 20 });
    expect(parseLateArrivalReport("I'm 20 minutes delayed")).toEqual({ isLate: true, etaMinutes: 20 });
    expect(parseLateArrivalReport("my train is 20 minutes delayed")).toEqual({ isLate: true, etaMinutes: 20 });
    expect(parseLateArrivalReport("half an hour delayed")).toEqual({ isLate: true, etaMinutes: 30 });
    expect(parseLateArrivalReport("sorry, 20 minutes delayed")).toEqual({ isLate: true, etaMinutes: 20 });
  });

  it("keeps past, questioned and early forms unread", () => {
    for (const body of ["the flight was 20 minutes delayed yesterday", "is it 20 minutes delayed?", "not delayed", "20 minutes early"]) {
      expect(parseLateArrivalReport(body)).toEqual({ isLate: false });
    }
  });
});
