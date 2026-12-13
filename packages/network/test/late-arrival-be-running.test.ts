import { describe, expect, test } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";
describe("parseLateArrivalReport be-running form", () => {
  test("be running late reads like be late", () => {
    expect(parseLateArrivalReport("I'll be running 10 minutes late")).toEqual({ isLate: true, etaMinutes: 10 });
    expect(parseLateArrivalReport("I will be running late")).toEqual({ isLate: true });
    expect(parseLateArrivalReport("I'll be running on time")).toEqual({ isLate: false });
  });
});
