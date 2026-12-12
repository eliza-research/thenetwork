import { describe, expect, it } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

describe("behind-by late-arrival reports", () => {
  it("reads behind-by forms like the behind-schedule form", () => {
    expect(parseLateArrivalReport("I'm behind by 20 minutes")).toEqual({ isLate: true, etaMinutes: 20 });
    expect(parseLateArrivalReport("behind by 20 minutes")).toEqual({ isLate: true, etaMinutes: 20 });
    expect(parseLateArrivalReport("sorry, I'm behind by half an hour")).toEqual({ isLate: true, etaMinutes: 30 });
    expect(parseLateArrivalReport("I'm behind by a few minutes")).toEqual({ isLate: true });
  });

  it("keeps negated, non-personal, vague, past and questioned forms unread", () => {
    for (const body of ["I'm not behind by 20 minutes", "the project is behind by 20 minutes", "behind by a lot", "I was behind by 20 minutes yesterday", "am I behind by 20 minutes?"]) {
      expect(parseLateArrivalReport(body)).toEqual({ isLate: false });
    }
  });
});
