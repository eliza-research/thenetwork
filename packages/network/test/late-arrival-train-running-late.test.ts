import { describe, expect, test } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

describe("parseLateArrivalReport train running late", () => {
  test("a vehicle running late reads like a delayed vehicle, with its amount", () => {
    expect(parseLateArrivalReport("my train is delayed")).toEqual({ isLate: true });
    expect(parseLateArrivalReport("my train is running late")).toEqual({ isLate: true });
    expect(parseLateArrivalReport("sorry, my bus is running 10 minutes late")).toEqual({ isLate: true, etaMinutes: 10 });
    expect(parseLateArrivalReport("train running ten minutes late")).toEqual({ isLate: true, etaMinutes: 10 });
  });

  test("history, a question, and a third person stay unread", () => {
    for (const body of ["my train was running late yesterday", "is my train running late?", "her train is running late"]) {
      expect(parseLateArrivalReport(body).isLate, body).toBe(false);
    }
  });
});
