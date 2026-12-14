import { describe, expect, test } from "vitest";
import { emptySignals, mergeSignals } from "../src/journeys/channels.ts";

describe("mergeSignals unknown counts", () => {
  test("a non-finite count does not poison the merged totals", () => {
    const into = emptySignals();
    into.repeatVenues = 2;
    const add = emptySignals();
    add.repeatVenues = NaN;
    add.maxPivotsUsed = Infinity;
    mergeSignals(into, add);
    expect(into.repeatVenues).toBe(2);
    expect(Number.isFinite(into.maxPivotsUsed)).toBe(true);
  });
  test("finite counts still merge", () => {
    const into = emptySignals();
    const add = emptySignals();
    add.repeatVenues = 3;
    add.onboardingTurns.push(4);
    mergeSignals(into, add);
    expect(into.repeatVenues).toBe(3);
    expect(into.onboardingTurns).toEqual([4]);
  });
});
