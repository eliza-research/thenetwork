import { describe, expect, it } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

// spec/groupLateArrival.md, "Tell the other booked participants I am running late":
// a direct late-arrival report reaches the other booked participants. The degree
// adverbs below state the same report as "a little late" / "very late".
describe("late-arrival report with a degree adverb", () => {
  it("reads degree-adverb forms like the a-little and very forms", () => {
    for (const body of [
      "I'm slightly late",
      "running slightly late",
      "I'll be slightly late",
      "I'm somewhat late",
      "I'm kind of late",
      "I'm kinda late",
      "I'm pretty late",
      "I'm quite late",
      "I'm rather late",
      "I'm a tad late",
      "I'm very slightly late",
      "I'm slightly behind schedule",
      "sorry, running pretty late",
      "I'm a little late",
      "I'm very late",
    ]) {
      expect(parseLateArrivalReport(body), body).toEqual({ isLate: true });
    }
  });

  it("keeps early, negated, questioned, and past forms from reading as a report", () => {
    for (const body of [
      "slightly early",
      "I'm slightly early",
      "not slightly late",
      "is she slightly late?",
      "slightly late yesterday",
      "I'm pretty late yesterday",
    ]) {
      expect(parseLateArrivalReport(body), body).toEqual({ isLate: false });
    }
  });
});
