import { describe, expect, it } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

describe("be-there late-arrival reports", () => {
  it("reads be/get-there forms like the I'll-be form", () => {
    expect(parseLateArrivalReport("I'll be there 20 minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
    expect(parseLateArrivalReport("I'll get there 20 minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
    expect(parseLateArrivalReport("I will be there 20 minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
    expect(parseLateArrivalReport("I'll be there late")).toEqual({ isLate: true });
    expect(parseLateArrivalReport("I'll get there late")).toEqual({ isLate: true });
    expect(parseLateArrivalReport("sorry, I'll be there half an hour late")).toEqual({ isLate: true, etaMinutes: 30 });
    expect(parseLateArrivalReport("I'll be there about 20 minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
  });

  it("keeps on-time, ETA-only, early, questioned and past forms unread", () => {
    for (const body of ["I'll be there on time", "I'll be there in 20 minutes", "I'll be there 20 minutes early", "will you be there late?", "I was there 20 minutes late yesterday", "I'll be there tomorrow"]) {
      expect(parseLateArrivalReport(body)).toEqual({ isLate: false });
    }
  });
});
