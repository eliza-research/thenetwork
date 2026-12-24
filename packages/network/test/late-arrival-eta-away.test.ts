import { describe, expect, test } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

describe("late-arrival report with an away/ETA tail", () => {
  test("a late report that states how far away the member is keeps its ETA", () => {
    for (const s of [
      "running late, 10 min away",
      "sorry, running late - 10 minutes away",
      "sorry I'm late, 10 minutes out",
      "I am late, be there in 10 minutes",
      "running late, ETA 10 minutes",
      "running late, ETA: 10 min",
      "running late, arriving in 10 minutes",
    ]) {
      expect(parseLateArrivalReport(s), s).toEqual({ isLate: true, etaMinutes: 10 });
    }
  });

  test("an away/ETA phrase without a late report is not a late report", () => {
    for (const s of ["10 minutes away", "ETA 10 minutes", "be there in 10 minutes", "running late, 10 minutes away from home"]) {
      expect(parseLateArrivalReport(s), s).toEqual({ isLate: false });
    }
  });
});
