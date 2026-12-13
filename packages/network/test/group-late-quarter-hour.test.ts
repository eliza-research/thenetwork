import { describe, expect, it } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

describe("parseLateArrivalReport quarter hour", () => {
  it("reads a quarter hour as 15 minutes", () => {
    expect(parseLateArrivalReport("running a quarter hour late")).toEqual({ isLate: true, etaMinutes: 15 });
    expect(parseLateArrivalReport("running a quarter-hour late")).toEqual({ isLate: true, etaMinutes: 15 });
    expect(parseLateArrivalReport("running a quarter of an hour late")).toEqual({ isLate: true, etaMinutes: 15 });
  });
  it("controls: non-late text stays not late", () => {
    expect(parseLateArrivalReport("see you at the cafe")).toEqual({ isLate: false });
  });
});
