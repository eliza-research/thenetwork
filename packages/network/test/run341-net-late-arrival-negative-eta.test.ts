import { describe, expect, test } from "vitest";
import { parseLateArrivalEtaMinutes, parseLateArrivalReport } from "../src/group-late-arrival.ts";

describe("net-late-arrival-negative-eta", () => {
  test("net-late-arrival-negative-eta", () => {
    expect(parseLateArrivalEtaMinutes("-5 minutes late")).toBeUndefined();
    expect(parseLateArrivalEtaMinutes("running 5 minutes late")).toBe(5);
    expect(parseLateArrivalReport("running 5 minutes late")).toEqual({ isLate: true, etaMinutes: 5 });
  });
});
