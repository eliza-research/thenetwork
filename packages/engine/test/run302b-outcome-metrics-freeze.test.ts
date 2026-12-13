import { describe, expect, test } from "vitest";
import { OUTCOME_METRICS } from "../src/packs/dating/biasMonitor.ts";

describe("outcome metrics freeze", () => {
  test("the metric list is frozen", () => {
    expect(Object.isFrozen(OUTCOME_METRICS)).toBe(true);
    expect(() => (OUTCOME_METRICS as string[]).push("clicks")).toThrow();
    expect(OUTCOME_METRICS).toEqual(["proposals", "dates", "secondDates"]);
  });
});
