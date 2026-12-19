import { describe, expect, it } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";

describe("metro-delayed late-arrival report", () => {
  it("reads metro delays like subway delays", () => {
    expect(parseLateArrivalReport("my metro is delayed")).toEqual({ isLate: true });
    expect(parseLateArrivalReport("sorry, my metro is delayed")).toEqual({ isLate: true });
    expect(parseLateArrivalReport("my subway is delayed")).toEqual({ isLate: true });
  });

  it("keeps non-delay metro mentions unread", () => {
    for (const body of ["my metro is on time", "the metro was great"]) {
      expect(parseLateArrivalReport(body).isLate).toBe(false);
    }
  });
});
