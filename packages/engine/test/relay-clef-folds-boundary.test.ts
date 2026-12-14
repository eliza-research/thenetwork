import { describe, expect, test } from "vitest";
import { compareRelayClefModes, type RelayFitRow } from "../src/relayClefFit.ts";

const rows: RelayFitRow[] = Array.from({ length: 20 }, (_, i) => ({
  cls: i % 2 === 0 ? "honest" : "scam",
  x: { scam: i % 2 === 0 ? 0.1 : 0.9 },
  confidence: 0.9,
  rulesStopped: false,
}));

describe("compareRelayClefModes fold count", () => {
  test("an impossible fold count is refused instead of scored", () => {
    for (const folds of [0, 1, -2, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => compareRelayClefModes(rows, { folds })).toThrow(RangeError);
    }
  });

  test("a usable fold count still compares modes", () => {
    const result = compareRelayClefModes(rows, { folds: 2 });
    expect(result.modes.length).toBeGreaterThan(0);
    expect(result.best).toBeTruthy();
  });
});
