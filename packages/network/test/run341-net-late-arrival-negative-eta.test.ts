import { describe, expect, test } from "vitest";
import { parseLateArrivalEtaMinutes, parseLateArrivalReport } from "../src/group-late-arrival.ts";

describe("net-late-arrival-negative-eta", () => {
  test("net-late-arrival-negative-eta", () => {
    expect(parseLateArrivalEtaMinutes("-5 minutes late")).toBeUndefined();
    expect(parseLateArrivalEtaMinutes("running 5 minutes late")).toBe(5);
    expect(parseLateArrivalEtaMinutes("5-10 minutes late")).toBe(10);
    expect(parseLateArrivalEtaMinutes("5 minutes late - 2 stops away")).toBe(5);
    expect(parseLateArrivalEtaMinutes("\u22125 minutes late")).toBeUndefined();
    expect(parseLateArrivalReport("running 5 minutes late")).toEqual({ isLate: true, etaMinutes: 5 });
  });
});
