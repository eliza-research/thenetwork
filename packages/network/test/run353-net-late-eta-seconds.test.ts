import { describe, expect, test } from "vitest";
import { parseLateArrivalEtaMinutes } from "../src/group-late-arrival.ts";

describe("net-late-eta-seconds", () => {
  test("net-late-eta-seconds", () => {
    expect(parseLateArrivalEtaMinutes("90 seconds late")).toBe(2);
    expect(parseLateArrivalEtaMinutes("10 minutes late")).toBe(10);
    expect(parseLateArrivalEtaMinutes("an hour late")).toBe(60);
  });
});
