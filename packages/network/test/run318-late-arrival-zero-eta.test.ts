import { describe, expect, test } from "vitest";
import { parseLateArrivalEtaMinutes } from "../src/group-late-arrival.ts";

describe("late-arrival-zero-eta", () => {
  test("late-arrival-zero-eta", () => {
    expect(parseLateArrivalEtaMinutes("0 minutes late")).toBeUndefined();
    expect(parseLateArrivalEtaMinutes("5 minutes late")).toBe(5);
    expect(parseLateArrivalEtaMinutes("2 hours late")).toBe(90);
  });
});
