import { describe, expect, test } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

describe("net-late-compact-hm", () => {
  test("net-late-compact-hm", () => {
    expect(parseLateArrivalReport("running 1h15 late")).toEqual({ isLate: true, etaMinutes: 75 });
    expect(parseLateArrivalReport("running 45 minutes late")).toEqual({ isLate: true, etaMinutes: 45 });
    expect(parseLateArrivalReport("see you at 1h15").isLate).toBe(false);
  });
});
