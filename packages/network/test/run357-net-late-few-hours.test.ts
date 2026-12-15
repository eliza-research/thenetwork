import { describe, expect, test } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

describe("net-late-few-hours", () => {
  test("net-late-few-hours", () => {
    expect(parseLateArrivalReport("running a few hours late").isLate).toBe(true);
    expect(parseLateArrivalReport("running 20 minutes late")).toEqual({ isLate: true, etaMinutes: 20 });
    expect(parseLateArrivalReport("see you soon").isLate).toBe(false);
  });
});
