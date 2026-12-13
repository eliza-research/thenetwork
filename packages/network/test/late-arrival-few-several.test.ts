import { describe, expect, test } from "vitest";
import { parseLateArrivalReport } from "../src/group-late-arrival.ts";
describe("parseLateArrivalReport few/several minutes", () => {
  test("bare few and several minutes late read like a few", () => {
    expect(parseLateArrivalReport("few minutes late").isLate).toBe(true);
    expect(parseLateArrivalReport("several minutes late").isLate).toBe(true);
    expect(parseLateArrivalReport("a few minutes late").isLate).toBe(true);
    expect(parseLateArrivalReport("few people came").isLate).toBe(false);
  });
});
